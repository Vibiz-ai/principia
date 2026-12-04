import { describe, expect, it } from 'vitest'
import type { CloudRouteName } from '../../../shared/cloud'
import { CloudAccountsSync } from '../accounts'
import type { CloudClient } from '../client'
import { vibizBrowserLogin, type VibizLoginDeps } from '../vibizLogin'

const KEY = 'vz_sk_testKEY0123456789'

/** A fake thelastapi: the device login answers `pending` n times, then `final`. */
function fakeApi(pending: number, final: Record<string, unknown>, start: Record<string, unknown> = {}) {
  const calls: string[] = []
  let polls = 0
  const fetch = (async (url: string, init: { body: string }) => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path === '/v1/cli/login') {
      expect(JSON.parse(init.body)).toMatchObject({ hostname: 'Principia · mac' })
      return new Response(JSON.stringify({ device_code: 'dev_1', user_code: 'ABCD', verification_uri_complete: 'https://thelastapi.dev/authorize?code=ABCD', interval: 1, expires_in: 600, ...start }), { status: 200 })
    }
    if (polls++ < pending) return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 })
    return new Response(JSON.stringify(final), { status: final.api_key ? 200 : 400 })
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

const deps = (fetch: typeof globalThis.fetch, opened: string[], extra: Partial<VibizLoginDeps> = {}): VibizLoginDeps => {
  let t = 0
  return { fetch, open: (u) => void opened.push(u), sleep: async (ms) => void (t += ms), now: () => t, hostname: 'Principia · mac', os: 'darwin', ...extra }
}

describe('thelastapi browser login', () => {
  it('opens the Authorize page, waits for approval and returns the key and account', async () => {
    const api = fakeApi(2, { api_key: KEY, account: { name: 'Lautaro’s stack' }, key: { access: 'full' } })
    const opened: string[] = []
    const r = await vibizBrowserLogin(deps(api.fetch, opened))
    expect(opened).toEqual(['https://thelastapi.dev/authorize?code=ABCD'])
    expect(r).toEqual({ apiKey: KEY, account: 'Lautaro’s stack', limited: false })
    expect(api.calls.filter((c) => c === '/v1/cli/login/token')).toHaveLength(3)
  })

  it('a declined login and an expired link end with a clear error', async () => {
    await expect(vibizBrowserLogin(deps(fakeApi(0, { error: 'access_denied' }).fetch, []))).rejects.toThrow(/declined/)
    await expect(vibizBrowserLogin(deps(fakeApi(99, {}, { expires_in: 3 }).fetch, []))).rejects.toThrow(/expired/)
  })

  it('never opens a page that is not https', async () => {
    const opened: string[] = []
    await expect(vibizBrowserLogin(deps(fakeApi(0, {}, { verification_uri_complete: 'javascript:alert(1)' }).fetch, opened))).rejects.toThrow(/unexpected/)
    expect(opened).toEqual([])
  })
})

describe('Connect thelastapi (CloudAccountsSync)', () => {
  function setup(linked: boolean) {
    const vault: Record<string, { value: string; label: string }> = {}
    let cloudKeys: string[] = []
    const remote = new Map<string, string>()
    const client = {
      async call(route: CloudRouteName, c: { params?: Record<string, string>; body?: unknown } = {}) {
        if (route === 'accounts') return { github: null, secrets: [...remote.keys()].map((name) => ({ name })) }
        if (route === 'sharedSecretPut') return remote.set(c.params!.name!, (c.body as { value: string }).value)
        if (route === 'sharedSecretDelete') return remote.delete(c.params!.name!)
        throw new Error(`unexpected ${route}`)
      }
    } as unknown as CloudClient
    const sync = new CloudAccountsSync({
      call: (f) => f(client),
      linked: () => linked,
      ghToken: async () => null,
      sharedKeyNames: () => Object.keys(vault),
      revealShared: (n) => vault[n]!.value,
      setShared: (n, value, label) => (vault[n] = { value, label }),
      removeShared: (n) => delete vault[n],
      sharedLabel: (n) => vault[n]?.label ?? null,
      cloudKeys: () => cloudKeys,
      setCloudKeys: (n) => (cloudKeys = n),
      vibizLogin: async () => ({ apiKey: KEY, account: 'Lautaro’s stack', limited: false })
    })
    return { sync, vault, remote }
  }

  it('saves VIBIZ_API_KEY as a Shared key for every company and sends it to the cloud', async () => {
    const t = setup(true)
    const v = await t.sync.connectVibiz()
    expect(t.vault.VIBIZ_API_KEY).toEqual({ value: KEY, label: 'thelastapi · Lautaro’s stack' })
    expect(t.remote.get('VIBIZ_API_KEY')).toBe(KEY)
    expect(v.vibiz).toEqual({ account: 'Lautaro’s stack', inCloud: true })
    const off = await t.sync.removeVibiz()
    expect(t.vault.VIBIZ_API_KEY).toBeUndefined()
    expect(t.remote.has('VIBIZ_API_KEY')).toBe(false)
    expect(off.vibiz).toBeNull()
  })

  it('without a cloud yet: saved on this Mac and marked, so it goes up when a cloud connects', async () => {
    const t = setup(false)
    const v = await t.sync.connectVibiz()
    expect(t.vault.VIBIZ_API_KEY?.value).toBe(KEY)
    expect(v).toMatchObject({ linked: false, cloudKeys: ['VIBIZ_API_KEY'], vibiz: { account: 'Lautaro’s stack', inCloud: true } })
  })
})

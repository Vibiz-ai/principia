/**
 * Guest share links through the relay: principiad on a private VM (no public address, no tailnet URL), a guest with
 * only the link. share.create makes a relay link whose secrets are all in the fragment; the web client's guest relay
 * client reaches principiad through the real relay inside the E2E tunnel and gets exactly guest scope: its one
 * agent, Watch read-only, nothing once revoked. Everything the relay receives or sends is recorded: the share token
 * (and the key derived from it) never appears there.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { RelayStore, sqliteAdapter, startRelay, type RunningRelay } from '@principia/relay'
import { createPrincipiad, loadConfig, wirePeople, type Principiad } from '@principia/server'
import { FakeDaemon } from '@principia/server/testing'
import { toB64u } from '@principia/link/b64u'
import { guestBoxSecret } from '@principia/link/crypto'
import { parseGuestLink, type GuestLink, type GuestRelayLink } from '@principia/web/guest'
import { createGuestRelayClient, detectHost } from '@principia/web/relay'

let relay: RunningRelay | null = null
let srv: Principiad | null = null
let dir = ''
afterEach(async () => {
  await srv?.close()
  await relay?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
  srv = null
  relay = null
})

/** every text frame any in-process `ws` socket sends: the relay's to principiad and to the guest, principiad's to the relay */
const wsSent: string[] = []
/** every frame the guest's own (browser-style) socket sends to the relay */
const guestSent: string[] = []
beforeAll(() => {
  const ws = createRequire(join(dirname(fileURLToPath(import.meta.url)), '../../relay/package.json'))('ws') as { WebSocket: { prototype: { send: (d: unknown, ...r: unknown[]) => void } } }
  const orig = ws.WebSocket.prototype.send
  ws.WebSocket.prototype.send = function (this: unknown, d: unknown, ...rest: unknown[]) {
    wsSent.push(String(d))
    return orig.call(this, d, ...rest)
  }
})

/** the browser's WebSocket, recording what it sends (what the relay receives from the guest) */
class RecordingWebSocket extends WebSocket {
  override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    guestSent.push(String(data))
    super.send(data)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until<T>(what: string, f: () => T, ms = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    const v = f()
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}
async function eventually<T>(what: string, f: () => Promise<T | null | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await f().catch(() => null)
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

let keyN = 0
async function setup() {
  dir = mkdtempSync(join(tmpdir(), 'pguest-'))
  const webDir = join(dir, 'web')
  mkdirSync(webDir)
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Principia</title>')
  const logs: string[] = []
  const store = new RelayStore(await sqliteAdapter(':memory:'))
  await store.migrate()
  relay = await startRelay({ store, push: async () => ({ ok: true }), webDir, log: (m) => logs.push(m) })
  const relayUrl = `http://127.0.0.1:${relay.port}`
  const config = loadConfig({}, { dataDir: dir, runDir: dir, port: 0, socketPath: join(dir, 'p.sock'), relayUrl, tailnetUrl: null, webDir: null })
  // no shareBase: a server reachable only through the relay makes relay links
  srv = await createPrincipiad({ config, daemon: new FakeDaemon(), logLevel: 'warn', diskUsedPct: () => 10, people: wirePeople({ sandbox: { cliFile: 'claude', cliArgs: [], modelEnvKeys: [] } }) })
  await srv.listen()
  await until('relay welcome', () => srv!.tunnel?.connected())

  const owner = { kind: 'owner' as const, deviceId: null }
  const own = async (cmd: string, args: Record<string, unknown>): Promise<any> => {
    const r = (await srv!.dispatcher.handle({ cmd, args, idempotencyKey: `own-${keyN++}-${Math.random()}`, wait: 0 } as any, owner)).body as any
    if (r.status !== 'ok') throw new Error(`${cmd}: ${JSON.stringify(r)}`)
    return r.result
  }
  const proj = async (name: string) => {
    const path = join(dir, `proj-${name}`)
    mkdirSync(path, { recursive: true })
    return own('project.add', { name, path })
  }
  const p1 = await proj('Shared')
  const shared = await own('agent.launch', { projectId: p1.id, prompt: 'x', worktree: 'main', name: 'shared' })
  const p2 = await proj('Other')
  const other = await own('agent.launch', { projectId: p2.id, prompt: 'y', worktree: 'main', name: 'other' })

  const share = async (mode: 'watch' | 'work') => {
    const s = await own('share.create', { agentId: shared.id, mode })
    const link = parseGuestLink(new URL(s.url))
    expect(link?.relay).toBeTruthy()
    return { share: s, link: link as GuestLink & { relay: GuestRelayLink } }
  }
  const guest = (link: GuestLink & { relay: GuestRelayLink }, live = false) => createGuestRelayClient(link, relayUrl, { WebSocket: RecordingWebSocket, live, callTimeoutMs: 5000 })
  return { relayUrl, logs, own, shared, other, share, guest }
}

describe('guest link -> relay -> principiad (real relay, real principiad, the web guest client)', () => {
  it('makes a relay link with every secret in the fragment; the relay serves the page and the guest reads its agent', async () => {
    const { relayUrl, share, guest, shared } = await setup()
    const { share: s, link } = await share('watch')
    const url = new URL(s.url)
    // the page the relay serves: /guest, nothing secret in the path or query
    expect(`${url.origin}${url.pathname}`).toBe(`${relayUrl}/guest`)
    expect(url.search).toBe('')
    expect(url.hash).toContain(`t=${link.token}`)
    expect(link.relay.serverId).toBe(srv!.services.devices.identity().serverId)
    expect(await detectHost({ origin: relayUrl })).toBe('relay')
    const page = await fetch(`${relayUrl}${url.pathname}`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('<title>Principia</title>')

    const g = guest(link)
    const self = await eventually('share.self through the tunnel', async () => {
      const r = await g.cmd('share.self', {})
      return r.status === 'ok' ? r.result : null
    })
    expect(self).toMatchObject({ shareId: s.id, mode: 'watch', agent: { id: shared.id, name: 'shared', procId: null, model: null } })
    const got = await g.cmd('agent.get', { agentId: shared.id })
    expect(got).toMatchObject({ status: 'ok', result: { id: shared.id, worktreeId: null, sessionId: null } })
    const read = await g.cmd('agent.read', { agentId: shared.id })
    expect(read.status).toBe('ok')

    // the audit says a guest of this share did it
    const row = srv!.core.db.get<{ actor: string }>(`SELECT actor FROM audit WHERE cmd = 'agent.get' ORDER BY at DESC LIMIT 1`)
    expect(JSON.parse(row!.actor)).toMatchObject({ kind: 'guest', shareId: s.id })
    g.stream.close()
  }, 30_000)

  it('guest scope only: no other agent, no lists, no owner commands; Watch cannot send, Work here can', async () => {
    const { share, guest, shared, other } = await setup()
    const watch = guest((await share('watch')).link)
    await eventually('watch up', async () => (await watch.cmd('share.self', {})).status === 'ok')
    for (const [cmd, args] of [
      ['agent.get', { agentId: other.id }],
      ['agent.read', { agentId: other.id }],
      ['agent.list', {}],
      ['status', {}],
      ['inbox.list', {}],
      ['share.list', {}],
      ['device.list', {}],
    ] as const) {
      await expect(watch.cmd(cmd as any, args as any), cmd).rejects.toMatchObject({ code: 'forbidden' })
    }
    await expect(watch.cmd('agent.send', { agentId: shared.id, text: 'hello' }, { idempotencyKey: 'web:guest-send-0001' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(watch.cmd('agent.stop', { agentId: shared.id }, { idempotencyKey: 'web:guest-stop-0001' })).rejects.toMatchObject({ code: 'forbidden' })

    const work = guest((await share('work')).link)
    await eventually('work up', async () => (await work.cmd('share.self', {})).status === 'ok')
    const sent = await work.cmd('agent.send', { agentId: shared.id, text: 'hello from the guest' }, { idempotencyKey: 'web:guest-send-0002' })
    expect(sent.status).toBe('ok')
    await expect(work.cmd('agent.send', { agentId: other.id, text: 'x' }, { idempotencyKey: 'web:guest-send-0003' })).rejects.toMatchObject({ code: 'forbidden' })
    watch.stream.close()
    work.stream.close()
  }, 30_000)

  it('a revoked share fails at once (open tunnel and new ones); a made-up link gets nothing', async () => {
    const { share, guest, shared, own } = await setup()
    const { share: s, link } = await share('work')
    const g = guest(link, true)
    await eventually('guest up', async () => (await g.cmd('share.self', {})).status === 'ok')
    await until('guest stream open', () => g.stream.state() === 'open')

    await own('share.revoke', { shareId: s.id })
    await expect(g.cmd('agent.get', { agentId: shared.id })).rejects.toMatchObject({ code: 'revoked' })
    await until('guest stream closed', () => g.stream.state() !== 'open')
    // a fresh tunnel with the same link: the relay no longer lets it through
    const again = guest(link)
    await expect(again.cmd('share.self', {})).rejects.toMatchObject({ code: 'revoked' })
    g.stream.close()

    // the right routing id with a wrong token: the relay refuses the ticket, principiad never hears of it
    const live = (await share('watch')).link
    const forged = guest({ ...live, token: 'A'.repeat(43) })
    await expect(forged.cmd('share.self', {})).rejects.toMatchObject({ code: 'revoked' })
    expect((await guest(live).cmd('share.self', {})).status).toBe('ok')
  }, 30_000)

  it('the relay never sees the share token or the key derived from it, nor any plaintext', async () => {
    const { share, guest, shared, logs } = await setup()
    wsSent.length = 0
    guestSent.length = 0
    const { link } = await share('work')
    const g = guest(link, true)
    await eventually('guest up', async () => (await g.cmd('share.self', {})).status === 'ok')
    await until('guest stream open', () => g.stream.state() === 'open')
    const marker = 'guest-plaintext-marker-7731'
    expect((await g.cmd('agent.send', { agentId: shared.id, text: marker }, { idempotencyKey: 'web:guest-send-0004' })).status).toBe('ok')
    await sleep(200)

    // coverage: principiad's own frames to the relay and the relay's to the guest were recorded
    expect(wsSent.some((m) => m.includes('"t":"devices"'))).toBe(true)
    expect(guestSent.some((m) => m.includes('"t":"auth"'))).toBe(true)
    const secret = toB64u(guestBoxSecret({ serverId: link.relay.serverId, guestId: link.relay.guestId, token: link.token }))
    const seen = [...wsSent, ...guestSent, ...logs].join('\n')
    for (const s of [link.token, encodeURIComponent(link.token), secret, marker, 'share.self', 'agent.send']) expect(seen).not.toContain(s)
    g.stream.close()
  }, 30_000)
})

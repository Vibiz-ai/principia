/**
 * A browser with no Tailscale: the web client (packages/web/src/lib) pairs through the real relay with only the
 * pairing link, then runs commands and gets live events from the real principiad, all inside the E2E tunnel. The
 * relay also serves the web page on the same origin, and never logs a tunnel payload.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RelayStore, sqliteAdapter, startRelay, type RunningRelay } from '@principia/relay'
import { createPrincipiad, loadConfig, type Principiad } from '@principia/server'
import { FakeDaemon } from '@principia/server/testing'
import type { PrincipiaEvent } from '@principia/protocol'
import { pairBrowser, pairBrowserViaRelay } from '@principia/web/pairing'
import { createRelayClient, createUnpairedRelayClient, detectHost, loadRelaySession, type KeyValueStore } from '@principia/web/relay'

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

function memStore(): KeyValueStore & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) }
}

async function setup() {
  dir = mkdtempSync(join(tmpdir(), 'pweb-'))
  const webDir = join(dir, 'web')
  mkdirSync(webDir)
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Principia</title>')
  const logs: string[] = []
  const store = new RelayStore(await sqliteAdapter(':memory:'))
  await store.migrate()
  relay = await startRelay({ store, push: async () => ({ ok: true }), webDir, log: (m) => logs.push(m) })
  const relayUrl = `http://127.0.0.1:${relay.port}`
  // principiad on a private VM: no tailnet URL at all, the relay is the only way in
  const config = loadConfig({}, { dataDir: dir, runDir: dir, port: 0, socketPath: join(dir, 'p.sock'), relayUrl, tailnetUrl: null, webDir: null })
  srv = await createPrincipiad({ config, daemon: new FakeDaemon(), logLevel: 'warn' })
  await srv.listen()
  await until('relay welcome', () => srv!.tunnel?.connected())
  const owner = { kind: 'owner' as const, deviceId: null }
  const start = (await srv.dispatcher.handle({ cmd: 'device.pair.start', args: { name: 'browser' }, idempotencyKey: `pair-start-${Math.random()}`, wait: 0 }, owner)).body as any
  return { relayUrl, uri: start.result.uri as string, qr: start.result.qr, logs }
}

describe('browser -> relay -> principiad (web client, real relay, real principiad)', () => {
  it('pairs with only the link, then runs status + agent.list and gets live events through the tunnel', async () => {
    const { relayUrl, uri, qr, logs } = await setup()

    // the page came from the relay: /v1/health says so, and the page itself is served there
    expect(await detectHost({ origin: relayUrl })).toBe('relay')
    const page = await fetch(`${relayUrl}/`)
    expect(page.headers.get('content-security-policy')).toContain(`ws://127.0.0.1:${relay!.port}`)

    const storage = memStore()
    const paired = await pairBrowserViaRelay(uri, 'Mac Chrome', { relayUrl, storage })
    expect(paired.device.id).toBe(qr.deviceId)
    expect(paired.device.platform).toBe('web')
    const dev = srv!.services.devices.list(false).find((d) => d.id === qr.deviceId)!
    expect(dev).toMatchObject({ platform: 'web', name: 'Mac Chrome' })

    const session = loadRelaySession(storage)!
    expect(session.relayUrl).toBe(relayUrl)
    const client = createRelayClient(session)
    expect(client.via).toEqual({ kind: 'relay', relayUrl })

    // the device ticket reaches the relay after pairing: the first calls may race it
    const status = await eventually('status through the tunnel', () => client.cmd('status', {}))
    expect(status.status).toBe('ok')
    expect((status as any).result.serverId).toBe(qr.serverId)

    const agents = await client.cmd('agent.list', {})
    expect(agents.status).toBe('ok')
    expect(Array.isArray((agents as any).result.items)).toBe(true)

    // the stream: open inside the same tunnel, then a live event caused by a command
    await until('stream open', () => client.stream.state() === 'open')
    expect(client.stream.connId()).toBeTruthy()
    const events: PrincipiaEvent[] = []
    client.stream.onEvent((e) => events.push(e))
    const added = await client.cmd('project.add', { name: 'From the browser', path: dir }, { idempotencyKey: 'web:proj-relay-0001' })
    expect(added.status).toBe('ok')
    const projectId = (added as any).result.id
    const made = await client.cmd(
      'routine.create',
      { projectId, name: 'nightly', prompt: 'p', trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'Europe/Rome' } },
      { idempotencyKey: 'web:routine-relay-0001' },
    )
    expect(made.status).toBe('ok')
    await until('routine event', () => events.find((e) => e.body.type === 'routine.updated'))

    // the audit says this browser did it
    const row = srv!.core.db.get<{ actor: string }>(`SELECT actor FROM audit WHERE cmd = 'routine.create' ORDER BY at DESC LIMIT 1`)
    expect(JSON.parse(row!.actor)).toMatchObject({ kind: 'owner', deviceId: qr.deviceId })

    // the relay logged routing facts only: no pairing secret, no command, no project name
    const all = logs.join('\n')
    for (const secret of [qr.secret, 'From the browser', 'project.add', session.boxSecret]) expect(all).not.toContain(secret)

    client.stream.close()
  }, 30_000)

  it('the Connect flow (pairBrowser with the relay-served client) pairs through the relay, and a revoked browser is cut off', async () => {
    const { relayUrl, uri, qr } = await setup()
    const storage = memStore()
    ;(globalThis as any).localStorage = storage
    try {
      const r = await pairBrowser(createUnpairedRelayClient(relayUrl), uri, 'Browser')
      expect(r.device.id).toBe(qr.deviceId)
      const session = loadRelaySession(storage)!
      const client = createRelayClient(session, { live: false, callTimeoutMs: 3000 })
      await eventually('status', async () => (await client.cmd('status', {})).status === 'ok')
      srv!.services.devices.revoke(qr.deviceId)
      await expect(client.cmd('status', {})).rejects.toMatchObject({ code: 'unavailable' })
      client.stream.close()
    } finally {
      delete (globalThis as any).localStorage
    }
  }, 30_000)

  it('a used or wrong pairing link gets nothing', async () => {
    const { relayUrl, uri } = await setup()
    await pairBrowserViaRelay(uri, 'first', { relayUrl, storage: memStore() })
    await expect(pairBrowserViaRelay(uri, 'second', { relayUrl, storage: memStore(), timeoutMs: 3000 })).rejects.toThrow()
    expect(srv!.services.devices.list(false)).toHaveLength(1)
  }, 30_000)
})

/**
 * Phone <-> principiad through the real relay, with the phone app's own tunnel client (packages/app) on one end and
 * principiad's RelayTunnel on the other: pairing keys from the app, the signed server hello, the E2E handshake,
 * commands and the event stream inside encrypted frames, and revocation closing the tunnel.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generateDeviceKeys } from '@principia/app/src/lib/crypto.ts'
import { fromB64u, toB64u } from '@principia/app/src/lib/b64u.ts'
import { TunnelTransport } from '@principia/app/src/lib/tunnel.ts'
import { EventStream } from '@principia/app/src/lib/stream.ts'
import type { WsLike } from '@principia/app/src/lib/transport.ts'
import { RelayStore, sqliteAdapter, startRelay, type RunningRelay } from '@principia/relay'
import { createPrincipiad, loadConfig, type Principiad } from '@principia/server'
import { FakeDaemon } from '@principia/server/testing'
import type { StreamServerMsg } from '@principia/protocol'

let relay: RunningRelay | null = null
let srv: Principiad | null = null
let fake: FakeDaemon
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

const nodeWs = (url: string): WsLike => new WebSocket(url) as unknown as WsLike

async function setup() {
  const store = new RelayStore(await sqliteAdapter(':memory:'))
  await store.migrate()
  relay = await startRelay({ store, push: async () => ({ ok: true }) })
  const relayUrl = `http://127.0.0.1:${relay.port}`
  dir = mkdtempSync(join(tmpdir(), 'ptun-'))
  const config = loadConfig({}, { dataDir: dir, runDir: dir, port: 0, socketPath: join(dir, 'p.sock'), relayUrl, webDir: null })
  srv = await createPrincipiad({ config, daemon: (fake = new FakeDaemon()), logLevel: 'warn' })
  await srv.listen()
  await until('relay welcome', () => srv!.tunnel?.connected())

  // the phone pairs (keys made by the app's own crypto), as it would after scanning the QR
  const owner = { kind: 'owner' as const, deviceId: null }
  const start = (await srv.dispatcher.handle({ cmd: 'device.pair.start', args: { name: 'phone' }, idempotencyKey: 'pair-start-0001', wait: 0 }, owner)).body as any
  const keys = generateDeviceKeys()
  const done = (await srv.dispatcher.handle(
    {
      cmd: 'device.pair.complete',
      args: { pairingId: start.result.pairingId, secret: start.result.qr.secret, name: 'iPhone', platform: 'ios', signPublicKey: toB64u(keys.sign.publicKey), boxPublicKey: toB64u(keys.box.publicKey) },
      idempotencyKey: 'pair-done-0001',
      wait: 0,
    },
    { kind: 'public' },
  )).body as any
  const qr = start.result.qr
  const tunnel = new TunnelTransport({
    relayUrl,
    serverId: qr.serverId,
    deviceId: done.result.device.id,
    boxSecret: keys.box.secret,
    serverBoxPublic: fromB64u(qr.serverBoxPublicKey),
    ws: nodeWs,
  })
  return { tunnel, deviceId: done.result.device.id as string }
}

describe('phone -> relay -> principiad tunnel (app client, real relay, real principiad)', () => {
  it('runs commands and the event stream end-to-end encrypted, as the paired device', async () => {
    const { tunnel, deviceId } = await setup()
    const st = await tunnel.call({ cmd: 'status', args: {}, wait: 0 })
    expect(st.status).toBe('ok')
    expect((st as any).result.serverId).toBe(srv!.services.devices.identity().serverId)

    // the stream: hello, then a live event caused by a command sent through the same tunnel
    const got: StreamServerMsg[] = []
    let opened = false
    const conn = tunnel.openStream({ onOpen: () => (opened = true), onMessage: (m) => got.push(m), onClose: () => undefined })
    await until('stream open', () => opened)
    await until('stream hello', () => got.find((m) => m.t === 'hello'))
    conn.send({ t: 'sub', topics: ['routine'] })
    await sleep(50)
    const added = (await tunnel.call({ cmd: 'project.add', args: { name: 'Via relay', path: dir }, idempotencyKey: 'proj-relay-0001', wait: 0 })) as any
    expect(added.status).toBe('ok')
    const made = await tunnel.call({
      cmd: 'routine.create',
      args: { projectId: added.result.id, name: 'r', prompt: 'p', trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'Europe/Rome' } },
      idempotencyKey: 'routine-relay-0001',
      wait: 0,
    })
    expect(made.status).toBe('ok')
    const ev = await until('routine event', () => got.find((m) => m.t === 'event' && m.event.body.type === 'routine.updated'))
    expect(ev).toBeTruthy()

    // the audit says the device did it (owner scope, its own device id)
    const row = srv!.core.db.get<{ actor: string }>(`SELECT actor FROM audit WHERE cmd = 'routine.create' ORDER BY at DESC LIMIT 1`)
    expect(JSON.parse(row!.actor)).toMatchObject({ kind: 'owner', deviceId })
    conn.close()
    tunnel.close()
  })

  it('a long colourful terminal and a huge answer never cost the server its relay socket', async () => {
    const { tunnel } = await setup()
    const p = (await tunnel.call({ cmd: 'project.add', args: { name: 'Big', path: dir }, idempotencyKey: 'proj-big-0001', wait: 0 })) as any
    const a = (await tunnel.call({ cmd: 'agent.launch', args: { projectId: p.result.id, prompt: 'x', worktree: 'main' }, idempotencyKey: 'agent-big-0001', wait: 0 })) as any
    expect(a.status).toBe('ok')
    const agentId = a.result.id as string
    // as Claude Code draws: escape codes (6 bytes each in JSON) and box drawing (3 bytes each)
    const line = '\u001b[38;5;246m\u001b[1m│\u001b[0m ──────✻ 😀 \u001b[2K\u001b[1A'
    const all = line.repeat(Math.ceil(1_500_000 / line.length))
    fake.output(a.result.procId, all)

    let closed = 0
    let hello = false
    let text = ''
    const conn = tunnel.openStream({
      onOpen: () => undefined,
      onMessage: (m) => {
        if (m.t === 'hello') hello = true
        if (m.t === 'term.data') {
          expect(m.start).toBe(text.length)
          text += m.data
        }
      },
      onClose: () => closed++,
    })
    await until('hello', () => hello)
    conn.send({ t: 'term.attach', agentId })
    await until('the whole terminal', () => text.length >= all.length || closed > 0)
    expect(closed).toBe(0)
    expect(text === all).toBe(true)

    // an answer that cannot fit fails alone
    const handle = srv!.dispatcher.handle.bind(srv!.dispatcher)
    srv!.dispatcher.handle = (async (req: any, caller: any) => {
      const r = await handle(req, caller)
      return req.cmd === 'status' ? { ...r, body: { ...r.body, result: { big: 'x'.repeat(2_000_000) } } } : r
    }) as any
    expect(await tunnel.call({ cmd: 'status', args: {}, wait: 0 })).toMatchObject({ status: 'error', error: { code: 'too_large' } })
    expect((await tunnel.call({ cmd: 'project.list', args: {}, wait: 0 })).status).toBe('ok')
    expect(closed).toBe(0)
    conn.close()
    tunnel.close()
  }, 20_000)

  it('a revoked device is cut off', async () => {
    const { tunnel, deviceId } = await setup()
    expect((await tunnel.call({ cmd: 'status', args: {}, wait: 0 })).status).toBe('ok')
    srv!.services.devices.revoke(deviceId)
    await expect(tunnel.call({ cmd: 'status', args: {}, wait: 0 })).rejects.toThrow()
    tunnel.close()
  })

  it('both ends reconnect on their own when the relay drops every connection (Cloud Run request timeout, redeploy)', async () => {
    const { tunnel } = await setup()
    const port = relay!.port
    let connected = false
    const events = new EventStream({ transport: tunnel, backoffMs: () => 200, onStatus: (c) => (connected = c) })
    events.start()
    await until('phone stream up', () => connected)
    expect((await tunnel.call({ cmd: 'status', args: {}, wait: 0 })).status).toBe('ok')

    // the relay goes away (every socket cut) and comes back on the same address with an empty store
    await relay!.close()
    await until('phone stream down', () => !connected)
    await until('principiad notices', () => !srv!.tunnel!.connected())
    const store = new RelayStore(await sqliteAdapter(':memory:'))
    await store.migrate()
    relay = await startRelay({ store, push: async () => ({ ok: true }), port })

    // principiad redials (and re-sends its device tickets); the phone's stream and calls come back without help
    await until('principiad redialed', () => srv!.tunnel?.connected(), 15_000)
    await until('phone stream back', () => connected, 15_000)
    expect((await tunnel.call({ cmd: 'status', args: {}, wait: 0 })).status).toBe('ok')
    events.stop()
    tunnel.close()
  }, 30_000)

  it('a relay redeploy moves principiad to the new revision (it asks /v1/health which one is current)', async () => {
    const store = new RelayStore(await sqliteAdapter(':memory:'))
    await store.migrate()
    const { tunnel } = await setup()
    // the relay from setup() said no revision: nothing to compare, nothing happens
    expect(await srv!.tunnel!.checkRevision()).toBe(false)
    const port = relay!.port
    await relay!.close()
    relay = await startRelay({ store, push: async () => ({ ok: true }), port, revision: 'principia-relay-00007-abc' })
    await until('redialed onto rev 7', () => srv!.tunnel?.connected() && (srv!.tunnel as any).rev === 'principia-relay-00007-abc', 15_000)
    const health = await (await fetch(`http://127.0.0.1:${port}/v1/health`)).json()
    expect(health).toEqual({ ok: true, v: 1, rev: 'principia-relay-00007-abc' })
    expect(await srv!.tunnel!.checkRevision()).toBe(false)

    // health now reports a newer revision (the old instance still holds our socket): principiad redials at once
    const deps = (srv!.tunnel as any).d
    deps.fetchImpl = async () => new Response(JSON.stringify({ ok: true, v: 1, rev: 'principia-relay-00008-def' }))
    expect(await srv!.tunnel!.checkRevision()).toBe(true)
    await until('down', () => !srv!.tunnel!.connected())
    await until('back up', () => srv!.tunnel?.connected(), 15_000)
    expect((await tunnel.call({ cmd: 'status', args: {}, wait: 0 })).status).toBe('ok')
    tunnel.close()
  }, 30_000)
})

describe('pairing through the relay (no Tailscale on the phone)', () => {
  async function startOnly() {
    const store = new RelayStore(await sqliteAdapter(':memory:'))
    await store.migrate()
    relay = await startRelay({ store, push: async () => ({ ok: true }) })
    const relayUrl = `http://127.0.0.1:${relay.port}`
    dir = mkdtempSync(join(tmpdir(), 'ptun-'))
    // no tailnetUrl at all: the relay is the only way in
    const config = loadConfig({}, { dataDir: dir, runDir: dir, port: 0, socketPath: join(dir, 'p.sock'), relayUrl, tailnetUrl: null, webDir: null })
    srv = await createPrincipiad({ config, daemon: new FakeDaemon(), logLevel: 'warn' })
    await srv.listen()
    await until('relay welcome', () => srv!.tunnel?.connected())
    const owner = { kind: 'owner' as const, deviceId: null }
    const start = (await srv.dispatcher.handle({ cmd: 'device.pair.start', args: { name: 'phone' }, idempotencyKey: `pair-start-${Math.random()}`, wait: 0 }, owner)).body as any
    return { relayUrl, qr: start.result.qr }
  }
  const completeArgs = (qr: any, keys: ReturnType<typeof generateDeviceKeys>) => ({
    pairingId: qr.pairingId,
    secret: qr.secret,
    name: 'iPhone',
    platform: 'ios',
    signPublicKey: toB64u(keys.sign.publicKey),
    boxPublicKey: toB64u(keys.box.publicKey),
  })

  it('pairs with only the QR, then the new device reconnects with its own ticket', async () => {
    const { relayUrl, qr } = await startOnly()
    expect(qr.deviceId).toMatch(/^dev_/)
    expect(qr.tailnetUrl).toBeNull()
    const keys = generateDeviceKeys()
    const pairing = new TunnelTransport({
      relayUrl,
      serverId: qr.serverId,
      deviceId: qr.deviceId,
      boxSecret: keys.box.secret,
      serverBoxPublic: fromB64u(qr.serverBoxPublicKey),
      ws: nodeWs,
      pairing: { secret: qr.secret, boxPublic: keys.box.publicKey },
    })
    // a pairing tunnel runs nothing but device.pair.complete
    const res = (await pairing.call({ cmd: 'device.pair.complete', args: completeArgs(qr, keys), idempotencyKey: 'pair-relay-0001', wait: 0 })) as any
    expect(res.status).toBe('ok')
    expect(res.result.device.id).toBe(qr.deviceId)
    pairing.close()

    const tunnel = new TunnelTransport({ relayUrl, serverId: qr.serverId, deviceId: qr.deviceId, boxSecret: keys.box.secret, serverBoxPublic: fromB64u(qr.serverBoxPublicKey), ws: nodeWs })
    const st = await until('device tunnel', async () => {
      try {
        return await tunnel.call({ cmd: 'status', args: {}, wait: 0 })
      } catch {
        return null
      }
    })
    expect((await st)!.status).toBe('ok')
    tunnel.close()
  })

  it('a pairing tunnel cannot run anything else, and a wrong secret never gets in', async () => {
    const { relayUrl, qr } = await startOnly()
    const keys = generateDeviceKeys()
    const opts = { relayUrl, serverId: qr.serverId, deviceId: qr.deviceId, boxSecret: keys.box.secret, serverBoxPublic: fromB64u(qr.serverBoxPublicKey), ws: nodeWs, handshakeTimeoutMs: 3000, callTimeoutMs: 3000 }
    const nosy = new TunnelTransport({ ...opts, pairing: { secret: qr.secret, boxPublic: keys.box.publicKey } })
    await expect(nosy.call({ cmd: 'status', args: {}, wait: 0 })).rejects.toThrow()
    nosy.close()
    // pair.complete with a different key than the one in its handshake is refused too
    const other = generateDeviceKeys()
    const swap = new TunnelTransport({ ...opts, pairing: { secret: qr.secret, boxPublic: keys.box.publicKey } })
    await expect(swap.call({ cmd: 'device.pair.complete', args: completeArgs(qr, other), idempotencyKey: 'pair-swap-0001', wait: 0 })).rejects.toThrow()
    swap.close()
    const wrong = new TunnelTransport({ ...opts, pairing: { secret: 'x'.repeat(43), boxPublic: keys.box.publicKey } })
    await expect(wrong.call({ cmd: 'device.pair.complete', args: completeArgs(qr, keys), idempotencyKey: 'pair-wrong-0001', wait: 0 })).rejects.toThrow()
    wrong.close()
    expect(srv!.services.devices.list(true)).toEqual([])
  })
})

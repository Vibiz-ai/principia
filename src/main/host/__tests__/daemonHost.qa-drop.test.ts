/**
 * QA (feat/session-daemon): a dropped app-to-daemon connection is not a dead daemon, and a held process that exits
 * between the app's `list` and its `attach` still ends its session.
 * - Before: any unexpected close marked every process lost (the reaper then SIGKILLed trees that still ran in the
 *   daemon) and boot reattach interrupted sessions whose processes ran on unowned, so the wake queue started copies.
 *   One way to drop it: an attach reply carrying a ring of control bytes (\u00XX = 6 units each) over MAX_LINE.
 * - Before: a process that exited after `list` was reattached as running; its exit never arrived.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type net from 'node:net'
import { DaemonServer, type DaemonPty } from '../../../daemon/server'
import { daemonSocketPath } from '../../../daemon/protocol'
import { DaemonHost } from '../daemonHost'
import type { DaemonClient } from '../daemonClient'
import { InAppHost } from '../processHost'
import type { PtyLike } from '../../sessions'
import { RemotePty } from '../remote'
import { heldSessions, reattachSessions, type ReattachDeps } from '../reattach'
import type { Session } from '../../../shared/types'
import { budget } from '../../../test/timing'

const until = async (fn: () => boolean, ms = budget(3000)): Promise<void> => {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

class FakePty implements DaemonPty {
  static all: FakePty[] = []
  pid = 70000 + FakePty.all.length
  private d: ((s: string) => void)[] = []
  private x: ((e: { exitCode: number }) => void)[] = []
  constructor() {
    FakePty.all.push(this)
  }
  onData(cb: (s: string) => void): unknown {
    this.d.push(cb)
    return null
  }
  onExit(cb: (e: { exitCode: number }) => void): unknown {
    this.x.push(cb)
    return null
  }
  write(s: string): void {
    this.emit(`echo:${s}`)
  }
  resize(): void {}
  kill(): void {
    this.exit(0)
  }
  emit(s: string): void {
    for (const cb of this.d) cb(s)
  }
  exit(code: number): void {
    for (const cb of this.x.splice(0)) cb({ exitCode: code })
  }
}

const dirs: string[] = []
const servers: DaemonServer[] = []
const hosts: DaemonHost[] = []
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop({ keep: true }).catch(() => undefined)
  for (const s of servers.splice(0)) await s.close({ kill: true }).catch(() => undefined)
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pqd-'))
  dirs.push(d)
  return d
}
const inApp = new InAppHost(() => ({ pid: 1, onData: () => null, onExit: () => null, write: () => undefined, resize: () => undefined, kill: () => undefined }) as PtyLike)
const opts = { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: {} }

async function daemon(ud: string): Promise<DaemonServer> {
  const s = new DaemonServer({ userData: ud, version: '1.0.0', build: 'b1', socketPath: daemonSocketPath(ud), spawnPty: () => new FakePty(), spawnPipe: () => { throw new Error('no') }, killGroup: () => false, exit: () => undefined, tickMs: 20 })
  servers.push(s)
  await s.listen()
  return s
}
function host(ud: string, o: Partial<ConstructorParameters<typeof DaemonHost>[0]> = {}): DaemonHost {
  const h = new DaemonHost({ userData: ud, appVersion: '1.0.0', build: () => 'b1', launch: async () => undefined, useForNew: () => true, inApp, launchWaitMs: budget(1000), reconnectDelaysMs: [0, 50, 100, 200], ...o })
  hosts.push(h)
  return h
}
/** what a too-long line (or any socket error) does to the app's side */
const drop = (c: DaemonClient): void => void (c as unknown as { sock: net.Socket }).sock.destroy()

describe('QA: a dropped connection to a live daemon', () => {
  it('reconnects: nothing is lost, output printed meanwhile arrives once, queued input goes through', async () => {
    const ud = tmp()
    const srv = await daemon(ud)
    const h = host(ud)
    await h.start()
    const p = h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_1', role: 'pty' }) as RemotePty
    await p.whenSpawned
    const lost: string[][] = []
    h.onLost((ids) => lost.push(ids))
    const out: string[] = []
    const exits: unknown[] = []
    p.onData((d) => out.push(d))
    p.onExit((e) => exits.push(e))
    FakePty.all.at(-1)!.emit('before|')
    await until(() => out.join('') === 'before|')
    const first = p.client
    drop(first)
    await until(() => first.closed)
    FakePty.all.at(-1)!.emit('during|')
    p.write('x')
    await until(() => p.client !== first && !p.suspended)
    await until(() => out.join('') === 'before|during|echo:x')
    FakePty.all.at(-1)!.emit('after')
    await until(() => out.join('') === 'before|during|echo:xafter')
    expect(lost).toEqual([])
    expect(exits).toEqual([])
    expect(p.lost).toBe(false)
    expect(srv.status().procs).toMatchObject([{ live: true }])
    expect(h.connected()).toBe(true)
    expect(h.heldSessions()).toEqual(new Set(['s_1']))
    // the exit still arrives over the new connection
    FakePty.all.at(-1)!.exit(5)
    await until(() => exits.length === 1)
    expect(exits).toEqual([{ exitCode: 5 }])
  })

  it('a spawn whose reply the drop swallowed is found again in the daemon, not failed', async () => {
    const ud = tmp()
    await daemon(ud)
    const h = host(ud)
    await h.start()
    const c = h.client!
    const p = h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_2', role: 'pty' }) as RemotePty
    drop(c) // the spawn request is written; its reply is lost
    const pid = await p.whenSpawned
    expect(pid).toBe(FakePty.all.at(-1)!.pid)
    expect(p.exited).toBe(false)
  })

  it('an attach reply bigger than one line (a ring of binary output) comes in chunks; the connection stays up', async () => {
    const ud = tmp()
    await daemon(ud)
    const h = host(ud)
    await h.start()
    const p = h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_3', role: 'pty' }) as RemotePty
    await p.whenSpawned
    await h.stop({ keep: true })
    const bin = Array.from({ length: 64 * 1024 }, (_, i) => String.fromCharCode(1 + (i % 14))).join('')
    for (let i = 0; i < 40; i++) FakePty.all.at(-1)!.emit(bin)

    const h2 = host(ud)
    const held = await h2.start()
    const lost: string[][] = []
    h2.onLost((ids) => lost.push(ids))
    const client = held[0]!.client
    const { remote, snap } = await h2.attach(client, held[0]!.procs[0]!, { out: 0 })
    expect(snap.out.data.length).toBe(2 * 1024 * 1024)
    expect(snap.out.data.slice(-bin.length)).toBe(bin)
    expect(client.closed).toBe(false)
    remote.prime(snap.out.start + snap.out.data.length, 0, held[0]!.procs[0]!.pid)
    expect(lost).toEqual([])
  })

  it('during boot reattach: sessions already taken back go on, the attach in flight is asked again, nothing is interrupted or discarded', async () => {
    const ud = tmp()
    const srv = await daemon(ud)
    const h = host(ud)
    await h.start()
    for (const id of ['s_a', 's_b', 's_c']) await (h.spawnPty('/bin/zsh', [], opts, { sessionId: id, role: 'pty' }) as RemotePty).whenSpawned
    await h.stop({ keep: true })

    const h2 = host(ud)
    const held = heldSessions(await h2.start())
    const rows: Record<string, Session> = Object.fromEntries(['s_a', 's_b', 's_c'].map((id) => [id, { id, status: 'running' } as Session]))
    const log: string[] = []
    const ptys = new Map<string, PtyLike>()
    let n = 0
    const d: ReattachDeps = {
      attach: async (c, p, from) => {
        // the connection drops right as the second session is being taken back
        if (++n === 2) drop(c)
        return h2.attach(c, p, from)
      },
      discard: async (c, p) => (log.push(`discard ${p.sessionId}`), h2.discard(c, p)),
      unhold: (id) => h2.unhold(id),
      getSession: (id) => rows[id] ?? null,
      sessions: {
        reattach: (s, pty) => (ptys.set(s.id, pty), log.push(`reattach ${s.id}`), s),
        finishAway: (s) => (log.push(`finish ${s.id}`), s)
      },
      chats: null,
      reopenChannel: () => null,
      grantOf: () => null,
      interrupted: (s) => void log.push(`interrupted ${s.id}`)
    }
    const lost: string[][] = []
    h2.onLost((ids) => lost.push(ids))
    const r = await reattachSessions(held, d)
    expect(r).toEqual({ reattached: ['s_a', 's_b', 's_c'], finished: [], interrupted: [], discarded: 0 })
    expect(log).toEqual(['reattach s_a', 'reattach s_b', 'reattach s_c'])
    await sleep(300)
    expect(lost).toEqual([])
    expect(srv.status().procs.filter((p) => p.live)).toHaveLength(3)
    // every one of them still streams and takes input
    for (const [id, pty] of ptys) {
      const got: string[] = []
      pty.onData((x) => got.push(x))
      pty.write(id)
      await until(() => got.join('').includes(`echo:${id}`))
    }
  })

  it('a daemon that is really gone (its pid dead) is reported lost at once, without waiting', async () => {
    const ud = tmp()
    const srv = await daemon(ud)
    const h = host(ud, { pidAlive: () => false, reconnectDelaysMs: [0, 60_000] })
    await h.start()
    const p = h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_d', role: 'pty' }) as RemotePty
    await p.whenSpawned
    const lost: string[][] = []
    h.onLost((ids) => lost.push(ids))
    await srv.close({ kill: false })
    await until(() => lost.length === 1, budget(1000))
    expect(lost[0]).toEqual(['s_d'])
    expect(p.lost).toBe(true)
  })
})

describe('QA: a held process that exits between list and attach', () => {
  it('ends its session (finishAway with its exit code and last output), is released, and is not reattached as running', async () => {
    const ud = tmp()
    const srv = await daemon(ud)
    const h = host(ud)
    await h.start()
    await (h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_1', role: 'pty' }) as RemotePty).whenSpawned
    await h.stop({ keep: true })

    const h2 = host(ud)
    const held = heldSessions(await h2.start())
    // after list, before attach
    FakePty.all.at(-1)!.emit('last words')
    FakePty.all.at(-1)!.exit(7)
    await sleep(50)
    const log: string[] = []
    const d: ReattachDeps = {
      attach: (c, p, from) => h2.attach(c, p, from),
      discard: (c, p) => h2.discard(c, p),
      unhold: (id) => h2.unhold(id),
      getSession: (id) => ({ id, status: 'running' }) as Session,
      sessions: {
        reattach: (s) => (log.push(`reattach ${s.id}`), s),
        finishAway: (s, exit, o) => (log.push(`finish ${s.id} ${exit.code} ${o.missed ?? ''}`), s)
      },
      chats: null,
      reopenChannel: () => null,
      grantOf: () => null,
      interrupted: (s) => void log.push(`interrupted ${s.id}`)
    }
    const r = await reattachSessions(held, d)
    expect(r).toMatchObject({ reattached: [], finished: ['s_1'] })
    expect(log).toEqual(['finish s_1 7 last words'])
    expect(h2.heldSessions()).toEqual(new Set())
    // released: the daemon keeps nothing for it
    await until(() => srv.status().procs.length === 0)
  })

  it('a proxy attached to an already-exited process delivers that exit when primed (no event will come)', async () => {
    const ud = tmp()
    const srv = await daemon(ud)
    const h = host(ud)
    await h.start()
    await (h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_2', role: 'pty' }) as RemotePty).whenSpawned
    await h.stop({ keep: true })
    const h2 = host(ud)
    const held = await h2.start()
    FakePty.all.at(-1)!.exit(3)
    await sleep(50)
    const proc = held[0]!.procs[0]!
    const { remote, snap } = await h2.attach(held[0]!.client, proc)
    expect(snap.info.exited).toMatchObject({ code: 3 })
    const exits: unknown[] = []
    ;(remote as RemotePty).onExit((e) => exits.push(e))
    remote.prime(snap.out.start + snap.out.data.length, 0, proc.pid)
    expect(exits).toEqual([{ exitCode: 3 }])
    await until(() => srv.status().procs.length === 0)
  })
})

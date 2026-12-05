import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DaemonServer, type DaemonPty } from '../../../daemon/server'
import { daemonSocketPath } from '../../../daemon/protocol'
import { DaemonHost } from '../daemonHost'
import { InAppHost, hostOf } from '../processHost'
import type { PtyLike } from '../../sessions'
import { RemoteChild, RemotePty } from '../remote'
import { daemonEnv } from '../launch'
import { budget } from '../../../test/timing'

const until = async (fn: () => boolean, ms = budget(3000)): Promise<void> => {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

class FakePty implements DaemonPty {
  static all: FakePty[] = []
  pid = 50000 + FakePty.all.length
  private d: ((s: string) => void)[] = []
  private x: ((e: { exitCode: number }) => void)[] = []
  written: string[] = []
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
    this.written.push(s)
    for (const cb of this.d) cb(`echo:${s}`)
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
  for (const h of hosts.splice(0)) await h.stop({ keep: false }).catch(() => undefined)
  for (const s of servers.splice(0)) await s.close({ kill: true }).catch(() => undefined)
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function server(userData: string, version: string, build = 'b1'): DaemonServer {
  const s = new DaemonServer({
    userData,
    version,
    build,
    socketPath: daemonSocketPath(userData),
    spawnPty: () => new FakePty(),
    spawnPipe: (file, args, opts) => spawn(file, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true }),
    killGroup: () => false,
    exit: () => undefined,
    tickMs: 20
  })
  servers.push(s)
  return s
}

const inAppPtys: string[] = []
const inApp = new InAppHost((file) => {
  inAppPtys.push(file)
  return { pid: 123, onData: () => null, onExit: () => null, write: () => undefined, resize: () => undefined, kill: () => undefined } as PtyLike
})

function host(userData: string, version: string, o: Partial<ConstructorParameters<typeof DaemonHost>[0]> = {}): DaemonHost {
  const h = new DaemonHost({
    userData,
    appVersion: version,
    build: () => 'b1',
    launch: async () => {
      await server(userData, version, o.build?.() ?? 'b1').listen()
    },
    useForNew: () => true,
    inApp,
    launchWaitMs: budget(2000),
    reconnectDelaysMs: [0, 50, 100],
    ...o
  })
  hosts.push(h)
  return h
}

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pdh-'))
  dirs.push(d)
  return d
}

const opts = { name: 'xterm-256color', cols: 80, rows: 24, cwd: '/', env: { PATH: '/bin' } }

describe('DaemonHost', () => {
  it('starts a daemon when none answers, spawns through it, and a second app run takes the process back', async () => {
    const ud = tmp()
    const h = host(ud, '1.0.0')
    expect(await h.start()).toMatchObject([{ procs: [], holds: [] }])
    expect(h.connected()).toBe(true)
    const p = h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_a', role: 'pty' })
    expect(hostOf(p)).toBe('daemon')
    expect(p.pid).toBe(0) // known once the daemon answers
    const pid = await (p as RemotePty).whenSpawned
    expect(pid).toBe(p.pid)
    const out: string[] = []
    p.onData((d) => out.push(d))
    p.write('ls\r')
    await until(() => out.join('') === 'echo:ls\r')
    ;(p as RemotePty).flushMark()
    await h.stop({ keep: true })
    FakePty.all.at(-1)!.emit(' while away')

    const h2 = host(ud, '1.0.0')
    const held = await h2.start()
    expect(held).toHaveLength(1)
    const proc = held[0]!.procs[0]!
    expect(proc).toMatchObject({ sessionId: 's_a', pid, mark: 'echo:ls\r'.length, exited: null })
    const { remote, snap } = await h2.attach(held[0]!.client, proc, { out: proc.mark })
    expect(snap.out.data).toBe(' while away')
    const more: string[] = []
    ;(remote as RemotePty).onData((d) => more.push(d))
    ;(remote as RemotePty).prime(snap.out.start + snap.out.data.length, 0, proc.pid)
    ;(remote as RemotePty).write('pwd\r')
    await until(() => more.join('') === 'echo:pwd\r')
    expect(h2.heldSessions()).toEqual(new Set(['s_a']))
  })

  it('a pipe child (a chat CLI) streams, takes stdin and reports its exit', async () => {
    const ud = tmp()
    const h = host(ud, '1.0.0')
    await h.start()
    const c = h.spawnChild('/bin/cat', [], { cwd: '/', env: { PATH: '/bin' } }, { sessionId: 's_b', role: 'chat' }) as RemoteChild
    const got: string[] = []
    c.stdout.on('data', (d) => void got.push(String(d)))
    const exits: unknown[] = []
    c.on('exit', (code, sig) => void exits.push([code, sig]))
    c.stdin.write('{"type":"user"}\n')
    await until(() => got.join('').includes('"user"'))
    c.stdin.end()
    await until(() => exits.length === 1)
    expect(exits[0]).toEqual([0, null])
  })

  it('falls back to the in-app host when no daemon can be reached, and when new sessions stay in-app', async () => {
    const ud = tmp()
    const h = host(ud, '1.0.0', { launch: async () => undefined, launchWaitMs: 200 })
    await h.start()
    expect(h.connected()).toBe(false)
    const p = h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_c', role: 'pty' })
    expect(hostOf(p)).toBe('in-app')
    const off = host(tmp(), '1.0.0', { useForNew: () => false })
    await off.start()
    expect(off.connected()).toBe(false)
    expect(hostOf(off.spawnPty('/bin/zsh', [], opts, { sessionId: 's_d', role: 'pty' }))).toBe('in-app')
  })

  it('an update hands over: the old build retires (sessions kept), a new daemon takes new sessions', async () => {
    const ud = tmp()
    await server(ud, '1.0.0', 'old').listen()
    const before = host(ud, '1.0.0', { build: () => 'old' })
    await before.start()
    const kept = before.spawnPty('/bin/zsh', [], opts, { sessionId: 's_old', role: 'pty' }) as RemotePty
    await kept.whenSpawned
    await before.stop({ keep: true })

    const after = host(ud, '1.0.1', { build: () => 'new' })
    const held = await after.start()
    const all = held.flatMap((x) => x.procs.map((p) => ({ client: x.client, p })))
    expect(all.map((x) => x.p.sessionId)).toEqual(['s_old'])
    expect(all[0]!.client.hello.daemon).toBe('1.0.0+old')
    // the main socket is the new build's
    expect(after.client?.hello.daemon).toBe('1.0.1+new')
    const fresh = after.spawnPty('/bin/zsh', [], opts, { sessionId: 's_new', role: 'pty' }) as RemotePty
    await fresh.whenSpawned
    expect(fresh.client.hello.daemon).toBe('1.0.1+new')
    // the old session still takes input through its daemon
    const { remote, snap } = await after.attach(all[0]!.client, all[0]!.p)
    const r = remote as RemotePty
    const seen: string[] = []
    r.onData((d) => seen.push(d))
    r.prime(snap.out.start + snap.out.data.length, 0, all[0]!.p.pid)
    r.write('x')
    await until(() => seen.join('') === 'echo:x')
    // and a third run finds both daemons
    await after.stop({ keep: true })
    const third = host(ud, '1.0.1', { build: () => 'new' })
    const again = await third.start()
    expect(again.flatMap((x) => x.procs.map((p) => p.sessionId)).sort()).toEqual(['s_new', 's_old'])
  })

  it('the daemon going away ends its processes as lost and says which sessions', async () => {
    const ud = tmp()
    const h = host(ud, '1.0.0', { useForNew: () => true })
    await h.start()
    const p = h.spawnPty('/bin/zsh', [], opts, { sessionId: 's_e', role: 'pty' }) as RemotePty
    await p.whenSpawned
    const lost: string[][] = []
    h.onLost((ids) => lost.push(ids))
    const exits: unknown[] = []
    p.onExit((e) => exits.push(e))
    const s = servers.at(-1)!
    // what kill -9 does to the socket: every connection drops at once
    await s.close({ kill: false })
    await until(() => lost.length === 1)
    expect(lost[0]).toEqual(['s_e'])
    expect(exits).toEqual([{ exitCode: 0, signal: 9 }])
    expect(p.lost).toBe(true)
  })

  it('a retired daemon that leaves after its last session ended is not a lost one; its exit arrives first', async () => {
    const ud = tmp()
    await server(ud, '1.0.0', 'old').listen()
    const before = host(ud, '1.0.0', { build: () => 'old' })
    await before.start()
    const kept = before.spawnPty('/bin/zsh', [], opts, { sessionId: 's_r', role: 'pty' }) as RemotePty
    await kept.whenSpawned
    await before.stop({ keep: true })
    const after = host(ud, '1.0.1', { build: () => 'new' })
    const held = await after.start()
    const old = held.find((x) => x.procs.length)!
    const { remote, snap } = await after.attach(old.client, old.procs[0]!)
    const r = remote as RemotePty
    r.prime(snap.out.start + snap.out.data.length, 0, old.procs[0]!.pid)
    const lost: string[][] = []
    after.onLost((ids) => lost.push(ids))
    const exits: unknown[] = []
    r.onExit((e) => exits.push(e))
    // the session ends: the retired daemon exits right after
    FakePty.all.find((p) => p.pid === old.procs[0]!.pid)!.exit(3)
    await until(() => old.client.closed)
    expect(exits).toEqual([{ exitCode: 3, signal: undefined }])
    expect(lost).toEqual([])
    expect(r.lost).toBe(false)
  })

  it('the daemon env never carries a session tag or token', () => {
    const env = daemonEnv({ PATH: '/bin', HIVE_SPAWN_ID: 's_x', PRINCIPIA_TOKEN: 'pct_x', HIVE_USER_DATA: '/x', HOME: '/h' })
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', ELECTRON_RUN_AS_NODE: '1' })
  })
})

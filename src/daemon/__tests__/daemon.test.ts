import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { Ring } from '../ring'
import { DaemonServer, type DaemonPty } from '../server'
import { ATTACH_CHUNK, LineReader, MAX_LINE, daemonSocketPath } from '../protocol'
import { DaemonClient, DaemonConnectError } from '../../main/host/daemonClient'
import type { AttachResult, DaemonStatus, ProcInfo } from '../protocol'
import { budget } from '../../test/timing'

const until = async (fn: () => boolean, ms = budget(3000)): Promise<void> => {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

class FakePty implements DaemonPty {
  static last: FakePty | null = null
  static n = 40000
  pid = ++FakePty.n
  written: string[] = []
  sizes: [number, number][] = []
  killed: string[] = []
  private d: ((s: string) => void)[] = []
  private x: ((e: { exitCode: number; signal?: number }) => void)[] = []
  constructor() {
    FakePty.last = this
  }
  onData(cb: (s: string) => void): unknown {
    this.d.push(cb)
    return null
  }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown {
    this.x.push(cb)
    return null
  }
  write(s: string): void {
    this.written.push(s)
  }
  resize(c: number, r: number): void {
    this.sizes.push([c, r])
  }
  kill(sig?: string): void {
    this.killed.push(sig ?? 'SIGHUP')
  }
  emit(s: string): void {
    for (const cb of this.d) cb(s)
  }
  exit(code: number): void {
    for (const cb of this.x) cb({ exitCode: code })
  }
}

const dirs: string[] = []
const servers: DaemonServer[] = []
const clients: DaemonClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const s of servers.splice(0)) await s.close({ kill: true }).catch(() => undefined)
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function tmpUserData(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-'))
  dirs.push(d)
  return d
}

async function makeServer(o: Partial<ConstructorParameters<typeof DaemonServer>[0]> = {}): Promise<{ server: DaemonServer; socketPath: string; exits: number[]; userData: string }> {
  const userData = o.userData ?? tmpUserData()
  const socketPath = o.socketPath ?? daemonSocketPath(userData)
  const exits: number[] = []
  const server = new DaemonServer({
    userData,
    version: '1.0.0',
    socketPath,
    spawnPty: () => new FakePty(),
    spawnPipe: (file, args, opts) => spawn(file, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true }),
    killGroup: () => false,
    exit: (c) => void exits.push(c),
    tickMs: 20,
    ...o
  })
  servers.push(server)
  await server.listen()
  return { server, socketPath, exits, userData }
}

async function connect(socketPath: string, app = '1.0.0'): Promise<DaemonClient> {
  const c = await DaemonClient.connect(socketPath, { app })
  clients.push(c)
  return c
}

describe('Ring', () => {
  it('keeps the last cap units with monotonic offsets', () => {
    const r = new Ring(10)
    r.append('abcdef')
    r.append('ghijkl')
    expect(r.start).toBe(2)
    expect(r.end).toBe(12)
    expect(r.since(0)).toEqual({ start: 2, data: 'cdefghijkl' })
    expect(r.since(8)).toEqual({ start: 8, data: 'ijkl' })
    expect(r.since(12)).toEqual({ start: 12, data: '' })
    expect(r.since(99)).toEqual({ start: 12, data: '' })
  })
  it('holds 2 MB per process by default', async () => {
    const { RING_CAP } = await import('../protocol')
    expect(RING_CAP).toBe(2 * 1024 * 1024)
  })
})

describe('LineReader', () => {
  it('splits lines and drops a line that is too long', () => {
    const got: unknown[] = []
    let long = 0
    const r = new LineReader((o) => got.push(o), () => long++, 20)
    r.push('{"a":1}\n{"b"')
    r.push(':2}\n')
    expect(got).toEqual([{ a: 1 }, { b: 2 }])
    r.push('x'.repeat(30))
    expect(long).toBe(1)
  })
})

describe('session daemon', () => {
  it('socket is 0600 in a 0700 folder', async () => {
    const { socketPath } = await makeServer()
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700)
  })

  it('a pipe process keeps running after the app disconnects; a new app attaches and replays from an offset', async () => {
    const { socketPath } = await makeServer()
    const a = await connect(socketPath)
    const seen: string[] = []
    a.on('p1', (e) => {
      if (e.e === 'data') seen.push(e.d)
    })
    const r = await a.request<{ pid: number }>('spawn', { procId: 'p1', sessionId: 's_1', kind: 'pipe', spec: { file: '/bin/cat', args: [], cwd: os.tmpdir(), env: { PATH: '/bin:/usr/bin' } }, meta: { role: 'chat' } })
    expect(r.pid).toBeGreaterThan(1)
    a.cast('write', { procId: 'p1', d: 'one\n' })
    await until(() => seen.join('').includes('one'))
    a.cast('mark', { procId: 'p1', at: 4 })
    a.close()
    await new Promise((res) => setTimeout(res, 50))
    // the app is gone: the process still runs (cat waits on stdin)
    expect(() => process.kill(r.pid, 0)).not.toThrow()

    const b = await connect(socketPath, '1.0.0')
    const list = await b.request<{ procs: ProcInfo[] }>('list', {})
    expect(list.procs).toHaveLength(1)
    const p = list.procs[0]!
    expect(p).toMatchObject({ procId: 'p1', sessionId: 's_1', kind: 'pipe', pid: r.pid, exited: null, mark: 4, meta: { role: 'chat' } })
    expect(p.spec?.file).toBe('/bin/cat')
    const live: string[] = []
    b.on('p1', (e) => {
      if (e.e === 'data') live.push(e.d)
    })
    const snap = await b.request<AttachResult>('attach', { procId: 'p1', from: 0 })
    expect(snap.out.data).toBe('one\n')
    expect(snap.in.data).toBe('one\n') // what the app wrote (a chat's answers are read back from it)
    b.cast('write', { procId: 'p1', d: 'two\n' })
    await until(() => live.join('').includes('two'))
    const tail = await b.request<AttachResult>('attach', { procId: 'p1', from: 4 })
    expect(tail.out).toEqual({ start: 4, data: 'two\n' })
    const exited: unknown[] = []
    b.on('p1', (e) => {
      if (e.e === 'exit') exited.push(e)
    })
    await b.request('end', { procId: 'p1' })
    await until(() => exited.length === 1)
    await b.request('release', { procId: 'p1' })
    expect((await b.request<{ procs: ProcInfo[] }>('list', {})).procs).toHaveLength(0)
  })

  it('pty: data, write, resize, signal and exit; an exit while the app is away is kept for it', async () => {
    const killed: [number, string][] = []
    const { socketPath } = await makeServer({ killGroup: (pid, sig) => (killed.push([pid, sig]), true) })
    const a = await connect(socketPath)
    const r = await a.request<{ pid: number }>('spawn', { procId: 'p2', sessionId: 's_2', kind: 'pty', spec: { file: '/bin/zsh', args: ['-l'], cwd: '/', env: {}, cols: 80, rows: 24 } })
    const pty = FakePty.last!
    expect(r.pid).toBe(pty.pid)
    const data: string[] = []
    a.on('p2', (e) => {
      if (e.e === 'data') data.push(`${e.at}:${e.d}`)
    })
    pty.emit('hello ')
    pty.emit('world')
    await until(() => data.length === 2)
    expect(data).toEqual(['0:hello ', '6:world'])
    a.cast('write', { procId: 'p2', d: 'ls\r' })
    a.cast('resize', { procId: 'p2', cols: 100, rows: 40 })
    await a.request('signal', { procId: 'p2', sig: 'SIGHUP' })
    expect(pty.written).toEqual(['ls\r'])
    expect(pty.sizes).toEqual([[100, 40]])
    expect(killed).toEqual([[pty.pid, 'SIGHUP']])
    await expect(a.request('signal', { procId: 'p2', sig: 'SIGBOGUS' })).rejects.toThrow(/unknown signal/)
    a.close()
    await new Promise((res) => setTimeout(res, 30))
    pty.emit(' more')
    pty.exit(3)
    const b = await connect(socketPath)
    const [p] = (await b.request<{ procs: ProcInfo[] }>('list', {})).procs
    expect(p!.exited).toMatchObject({ code: 3 })
    const snap = await b.request<AttachResult>('attach', { procId: 'p2', from: 6 })
    expect(snap.out.data).toBe('world more')
    await expect(b.request('spawn', { procId: 'p2', sessionId: 's_2', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })).resolves.toBeTruthy()
  })

  it('refuses a second live process with the same id and bad ids', async () => {
    const { socketPath } = await makeServer()
    const a = await connect(socketPath)
    const spec = { file: '/bin/zsh', args: [], cwd: '/' }
    await a.request('spawn', { procId: 'p3', sessionId: 's_3', kind: 'pty', spec })
    await expect(a.request('spawn', { procId: 'p3', sessionId: 's_3', kind: 'pty', spec })).rejects.toThrow(/already running/)
    await expect(a.request('spawn', { procId: 'bad id!', sessionId: 's_3', kind: 'pty', spec })).rejects.toThrow(/bad process/)
    await expect(a.request('nope', {})).rejects.toThrow(/no method/)
  })

  it('a pipe whose program is missing is a spawn error, not a hang', async () => {
    const { socketPath } = await makeServer()
    const a = await connect(socketPath)
    await expect(a.request('spawn', { procId: 'p9', sessionId: 's_9', kind: 'pipe', spec: { file: '/nonexistent/claude', args: [], cwd: '/' } })).rejects.toThrow(/could not start/)
  })

  it('holds keep a session for the app while it is away', async () => {
    const { socketPath } = await makeServer()
    const a = await connect(socketPath)
    a.cast('hold', { sessionId: 's_4', meta: { kind: 'chat', state: { mode: 'chat' } } })
    a.close()
    const b = await connect(socketPath)
    const r = await b.request<{ holds: { sessionId: string; meta: unknown }[] }>('list', {})
    expect(r.holds).toMatchObject([{ sessionId: 's_4', meta: { kind: 'chat', state: { mode: 'chat' } } }])
    await b.request('unhold', { sessionId: 's_4' })
    expect((await b.request<{ holds: unknown[] }>('list', {})).holds).toEqual([])
  })

  it('exits after the idle time with nothing kept and no app; never while a process runs', async () => {
    let now = 1_000_000
    const { socketPath, exits, server } = await makeServer({ now: () => now, idleMs: 600_000 })
    const a = await connect(socketPath)
    await a.request('spawn', { procId: 'p5', sessionId: 's_5', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })
    a.close()
    await new Promise((r) => setTimeout(r, 40))
    now += 3600_000
    server.onTick()
    expect(exits).toEqual([])
    FakePty.last!.exit(0)
    server.onTick()
    // the app comes back and takes the exit: from then on nothing is kept
    const b = await connect(socketPath)
    await b.request('release', { procId: 'p5' })
    b.close()
    await new Promise((r) => setTimeout(r, 40))
    server.onTick()
    now += 599_000
    server.onTick()
    expect(exits).toEqual([])
    now += 2000
    server.onTick()
    await until(() => exits.length === 1)
    expect(fs.existsSync(socketPath)).toBe(false)
  })

  it('a daemon no app ever attached to (every app refused) exits after the unused time, not the idle time', async () => {
    let now = 1_000_000
    const { socketPath, exits, server } = await makeServer({ now: () => now, idleMs: 600_000, unusedMs: 60_000, peer: async () => 'it runs detached, from a process launchd adopted' })
    await expect(connect(socketPath)).rejects.toThrow()
    server.onTick()
    now += 59_000
    server.onTick()
    expect(exits).toEqual([])
    now += 2000
    server.onTick()
    await until(() => exits.length === 1)
  })

  it('once an app has attached, only the idle time applies', async () => {
    let now = 1_000_000
    const { socketPath, exits, server } = await makeServer({ now: () => now, idleMs: 600_000, unusedMs: 60_000 })
    const a = await connect(socketPath)
    a.close()
    await new Promise((r) => setTimeout(r, 40))
    server.onTick()
    now += 120_000
    server.onTick()
    expect(exits).toEqual([])
    now += 600_000
    server.onTick()
    await until(() => exits.length === 1)
  })

  it('QA: never idles out while it keeps an exit or a hold for the app that is away (output, exit code, an asleep chat)', async () => {
    let now = 1_000_000
    const { socketPath, exits, server } = await makeServer({ now: () => now, idleMs: 600_000 })
    const a = await connect(socketPath)
    await a.request('spawn', { procId: 'p9', sessionId: 's_9', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })
    await a.request('hold', { sessionId: 's_10', meta: { kind: 'chat' } })
    a.close()
    await new Promise((r) => setTimeout(r, 40))
    FakePty.last!.emit('BUILD FINISHED')
    FakePty.last!.exit(4)
    server.onTick()
    for (let i = 0; i < 12; i++) {
      now += 3600_000
      server.onTick()
    }
    expect(exits).toEqual([])
    expect(server.status().holds).toEqual(['s_10'])
    // the app comes back: the session's last output and exit code are still there
    const b = await connect(socketPath)
    const r = await b.request<{ procs: ProcInfo[] }>('list', {})
    expect(r.procs).toMatchObject([{ procId: 'p9', exited: { code: 4 } }])
    const snap = await b.request<{ out: { data: string } }>('attach', { procId: 'p9', from: 0 })
    expect(snap.out.data).toBe('BUILD FINISHED')
    b.close()
    await new Promise((r) => setTimeout(r, 40))
    // an exit nobody takes is kept 24 h, a hold 7 days; then the daemon may go
    now += 13 * 3600_000
    server.onTick()
    expect(server.status().procs).toEqual([])
    expect(exits).toEqual([])
    now += 7 * 24 * 3600_000
    server.onTick()
    expect(server.status().holds).toEqual([])
    now += 600_001
    server.onTick()
    await until(() => exits.length === 1)
  })

  it('a process signalled with release is forgotten once it ends (a discarded session keeps nothing)', async () => {
    const { socketPath, server } = await makeServer()
    const a = await connect(socketPath)
    await a.request('spawn', { procId: 'p11', sessionId: 's_11', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })
    await a.request('signal', { procId: 'p11', sig: 'SIGHUP', group: false, release: true })
    expect(FakePty.last!.killed).toEqual(['SIGHUP'])
    expect(server.status().procs).toHaveLength(1)
    FakePty.last!.exit(0)
    await until(() => server.status().procs.length === 0)
  })

  it('attach and read send a long ring in bounded lines (control bytes would blow one line past MAX_LINE)', async () => {
    const { socketPath } = await makeServer()
    const a = await connect(socketPath)
    await a.request('spawn', { procId: 'p12', sessionId: 's_12', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })
    const bin = Array.from({ length: 64 * 1024 }, (_, i) => String.fromCharCode(1 + (i % 14))).join('')
    for (let i = 0; i < 40; i++) FakePty.last!.emit(bin)
    const snap = await a.request<{ info: ProcInfo; out: { start: number; data: string } }>('attach', { procId: 'p12', from: 0, max: ATTACH_CHUNK })
    expect(snap.out.data.length).toBe(ATTACH_CHUNK)
    expect(JSON.stringify(snap.out.data).length).toBeLessThan(MAX_LINE)
    let end = snap.out.start + snap.out.data.length
    let all = snap.out.data
    while (end < snap.info.out.end) {
      const r = await a.request<{ start: number; data: string }>('read', { procId: 'p12', ring: 'out', from: end, max: 10 * 1024 * 1024 })
      expect(r.data.length).toBeLessThanOrEqual(ATTACH_CHUNK)
      all += r.data
      end = r.start + r.data.length
    }
    expect(all.length).toBe(snap.info.out.end - snap.info.out.start)
    expect(all.slice(-bin.length)).toBe(bin)
  })

  it('an app connected keeps it from going idle', async () => {
    let now = 1_000_000
    const { socketPath, exits, server } = await makeServer({ now: () => now, idleMs: 1000 })
    await connect(socketPath)
    await new Promise((r) => setTimeout(r, 20))
    now += 10_000
    server.onTick()
    expect(exits).toEqual([])
  })

  it('refuses another protocol major and peers the check refuses', async () => {
    const { socketPath } = await makeServer()
    await expect(DaemonClient.connect(socketPath, { app: 'x', proto: 2 })).rejects.toBeInstanceOf(DaemonConnectError)
    const other = await makeServer({ peer: async () => 'it runs inside a Principia session' })
    await expect(DaemonClient.connect(other.socketPath, { app: 'x' })).rejects.toThrow(/inside a Principia session/)
  })

  it('a probe may only read status', async () => {
    const { socketPath } = await makeServer()
    const p = await DaemonClient.connect(socketPath, { app: 'cli', role: 'probe' })
    clients.push(p)
    const st = await p.request<DaemonStatus>('status', {})
    expect(st).toMatchObject({ version: '1.0.0', proto: 1, clients: 0 })
    await expect(p.request('list', {})).rejects.toThrow(/probe/)
  })

  it('retire: moves its socket aside, starts nothing new, exits when its last process ends; a new daemon takes the path', async () => {
    const userData = tmpUserData()
    const old = await makeServer({ userData, version: '1.0.0' })
    const a = await connect(old.socketPath)
    await a.request('spawn', { procId: 'p6', sessionId: 's_6', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })
    const pty = FakePty.last!
    const r = await a.request<{ socketPath: string }>('retire', {})
    expect(r.socketPath).toMatch(/daemon-v1-retired-\d+\.sock$/)
    expect(fs.existsSync(old.socketPath)).toBe(false)
    expect(fs.existsSync(r.socketPath)).toBe(true)
    await expect(a.request('spawn', { procId: 'p7', sessionId: 's_7', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })).rejects.toThrow(/handing over/)
    // the new daemon listens on the main path while the old one still serves its session
    const fresh = await makeServer({ userData, version: '1.0.1' })
    expect(fresh.socketPath).toBe(old.socketPath)
    const viaRetired = await connect(r.socketPath)
    expect((await viaRetired.request<{ procs: ProcInfo[] }>('list', {})).procs).toHaveLength(1)
    expect(old.exits).toEqual([])
    pty.exit(0)
    // its exit is kept until the app takes it
    await new Promise((r) => setTimeout(r, 100))
    expect(old.exits).toEqual([])
    await viaRetired.request('release', { procId: 'p6' })
    await until(() => old.exits.length === 1)
    expect(fs.existsSync(r.socketPath)).toBe(false)
    expect(fs.existsSync(fresh.socketPath)).toBe(true)
  })

  it('a second daemon on a socket that answers does not start', async () => {
    const { userData } = await makeServer()
    await expect(makeServer({ userData })).rejects.toThrow(/already answers/)
  })

  it('close({kill}) stops every process', async () => {
    const killed: string[] = []
    const { socketPath, server } = await makeServer({ killGroup: (_p, s) => (killed.push(s), false) })
    const a = await connect(socketPath)
    await a.request('spawn', { procId: 'p8', sessionId: 's_8', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })
    const pty = FakePty.last!
    const closing = server.close({ kill: true })
    await new Promise((r) => setTimeout(r, 20))
    pty.exit(0)
    await closing
    expect(pty.killed[0]).toBe('SIGHUP')
  })
})

describe('daemon status', () => {
  it('reports pid, version, sessions', async () => {
    vi.useRealTimers()
    const { socketPath } = await makeServer({ version: '2.3.4', build: 'abc' })
    const a = await connect(socketPath, '2.3.4+abc')
    expect(a.hello).toMatchObject({ daemon: '2.3.4+abc', proto: 1, pid: process.pid })
    await a.request('spawn', { procId: 'p10', sessionId: 's_10', kind: 'pty', spec: { file: '/bin/zsh', args: [], cwd: '/' } })
    const st = await a.request<DaemonStatus>('status', {})
    expect(st.procs).toMatchObject([{ procId: 'p10', sessionId: 's_10', live: true }])
    expect(st.clients).toBe(1)
  })
})

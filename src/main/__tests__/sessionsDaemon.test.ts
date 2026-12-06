import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DB } from '../db'
import { Store } from '../db/store'
import { SessionManager, type PtyLike, type SessionDeps } from '../sessions'

let nativeOk = true
try {
  openDatabase(':memory:').close()
} catch {
  nativeOk = false
}
const d = nativeOk ? describe : describe.skip

/** A pty the session daemon holds: pid 0 until the daemon answers, `detach()` at quit. */
class HeldPty implements PtyLike {
  static all: HeldPty[] = []
  readonly hosted = 'daemon' as const
  pid = 0
  detached = false
  killed = 0
  written: string[] = []
  private dataCb: (d: string) => void = () => {}
  private exitCb: (e: { exitCode: number; signal?: number }) => void = () => {}
  resolve!: (pid: number) => void
  readonly whenSpawned = new Promise<number>((r) => (this.resolve = r))
  constructor() {
    HeldPty.all.push(this)
  }
  answer(pid: number): void {
    this.pid = pid
    this.resolve(pid)
  }
  onData(cb: (d: string) => void) {
    this.dataCb = cb
  }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void) {
    this.exitCb = cb
  }
  write(d: string) {
    this.written.push(d)
  }
  resize() {}
  kill() {
    this.killed++
    this.exit(129)
  }
  detach() {
    this.detached = true
  }
  emit(d: string) {
    this.dataCb(d)
  }
  exit(code: number) {
    this.exitCb({ exitCode: code })
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let db: DB
let store: Store
let tmp: string
let deps: SessionDeps
let keep = true
let hosts: [string, string][]
let registered: [string, number][]
let reaped: string[]
let reapOpts: [string, unknown][]
let killedGroups: number[]

beforeEach(() => {
  if (!nativeOk) return
  db = openDatabase(':memory:')
  store = new Store(db)
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-sessd-'))
  const paths = { userData: tmp, artifactsRoot: path.join(tmp, 'artifacts'), sessionLogsDir: path.join(tmp, 'logs'), scratchDir: path.join(tmp, 'scratch') }
  for (const p of Object.values(paths)) fs.mkdirSync(p, { recursive: true })
  keep = true
  hosts = []
  registered = []
  reaped = []
  reapOpts = []
  killedGroups = []
  HeldPty.all = []
  deps = {
    store,
    paths,
    spawnPty: () => new HeldPty(),
    interactiveSpawn: (_p, opts) => ({ file: '/bin/claude', args: ['--session-id', opts.freshAgentSessionId ?? 'u'], stripEnv: [], agentSessionId: opts.freshAgentSessionId ?? 'u' }),
    baseEnv: () => ({ PATH: '/usr/bin', HOME: '/Users/x' }),
    secrets: { resolve: () => ({}), redact: (t) => t.split('SECRET').join('••••') },
    emitData: () => undefined,
    emitExit: () => undefined,
    emitUpdated: () => undefined,
    keepOnQuit: () => keep,
    onHost: (id, h) => hosts.push([id, h]),
    reaper: {
      userData: tmp,
      tag: () => ({}),
      register: (id: string, pid: number | null | undefined) => void registered.push([id, pid ?? -1]),
      collect: async () => [],
      reap: async (id: string, opts?: unknown) => {
        reaped.push(id)
        reapOpts.push([id, opts])
        return 0
      },
      reapAllSync: () => 0,
      leftovers: async () => [],
      stopLeftovers: async () => 0
    },
    killGroup: (pid) => {
      killedGroups.push(pid)
      return true
    }
  }
})
afterEach(() => {
  if (!nativeOk) return
  db.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

d('SessionManager with the session daemon (CLI-FIRST.md §13.3)', () => {
  it('a daemon-held pty gets its pid once the daemon answers; the row says where it runs', async () => {
    const mgr = new SessionManager(deps)
    const s = mgr.create({ adapter: 'shell', cols: 80, rows: 24 })
    expect(s.pid).toBeNull()
    expect(registered).toEqual([])
    expect(hosts).toEqual([[s.id, 'daemon']])
    HeldPty.all[0]!.answer(777)
    await sleep(0)
    expect(registered).toEqual([[s.id, 777]])
    expect(store.getSession(s.id)!.pid).toBe(777)
    expect(mgr.heldIds()).toEqual([s.id])
  })

  it('quit with "Keep agents running" lets held sessions go (no kill), and kills them when it is off', async () => {
    const mgr = new SessionManager(deps)
    const s = mgr.create({ adapter: 'shell', cols: 80, rows: 24 })
    const pty = HeldPty.all[0]!
    pty.answer(901)
    await sleep(0)
    expect(mgr.killAllNow()).toBe(0)
    await mgr.shutdown()
    expect(pty.detached).toBe(true)
    expect(killedGroups).toEqual([])
    expect(store.getSession(s.id)!.status).toBe('running')
    expect(mgr.keeping()).toEqual([s.id])

    keep = false
    const m2 = new SessionManager(deps)
    m2.create({ adapter: 'shell', cols: 80, rows: 24 })
    HeldPty.all[1]!.answer(902)
    await sleep(0)
    expect(m2.killAllNow()).toBe(1)
    expect(killedGroups).toEqual([902])
  })

  it('takes a session back: same row, log plus what it printed while away, input works, its exit ends it', async () => {
    const mgr = new SessionManager(deps)
    const s = mgr.create({ adapter: 'shell', cols: 80, rows: 24 })
    HeldPty.all[0]!.answer(903)
    await sleep(0)
    HeldPty.all[0]!.emit('before quit\r\n')
    await sleep(40)
    await mgr.shutdown()

    const next = new SessionManager(deps)
    const pty = new HeldPty()
    pty.pid = 903
    const row = next.reattach(store.getSession(s.id)!, pty, { missed: 'while away SECRET\r\n' })
    expect(row.status).toBe('running')
    const sb = next.attach(s.id).scrollback
    expect(sb).toContain('before quit')
    expect(sb).toContain('while away ••••')
    expect(sb).not.toContain('SECRET')
    next.write(s.id, 'ls\r')
    expect(pty.written).toEqual(['ls\r'])
    expect(registered.at(-1)).toEqual([s.id, 903])
    pty.exit(0)
    await sleep(20)
    expect(store.getSession(s.id)!.status).toBe('exited')
    expect(reaped).toContain(s.id)
  })

  it('QA: after a kill -9 of the app the reattached log has no line twice (the log is cut back to the mark)', async () => {
    const mgr = new SessionManager(deps)
    const s = mgr.create({ adapter: 'shell', cols: 80, rows: 24 })
    const pty = HeldPty.all[0]!
    const sizes: number[] = []
    ;(pty as HeldPty & { logged(b: number): void }).logged = (b) => void sizes.push(b)
    pty.answer(904)
    await sleep(0)
    pty.emit('tick 1\r\n')
    await sleep(40)
    // the session told its pty how long the log is once the line was in it (the daemon's mark carries that)
    const atMark = sizes.at(-1)!
    expect(atMark).toBe(fs.statSync(store.sessionLogPath(s.id)!).size)
    pty.emit('tick 2\r\n')
    await sleep(40)
    // killed here: the daemon's mark is still after "tick 1"; what it printed since comes back from its ring
    const next = new SessionManager(deps)
    const again = new HeldPty()
    again.pid = 904
    next.reattach(store.getSession(s.id)!, again, { missed: 'tick 2\r\ntick 3\r\n', logAt: atMark })
    const sb = next.attach(s.id).scrollback
    expect(sb.split('tick 2').length - 1).toBe(1)
    expect(sb).toContain('tick 3')
    expect(fs.readFileSync(store.sessionLogPath(s.id)!, 'utf8').split('tick 2').length - 1).toBe(1)
  })

  it('a session whose process ended while the app was away ends normally with its last output logged', () => {
    const mgr = new SessionManager(deps)
    const s = mgr.create({ adapter: 'shell', cols: 80, rows: 24 })
    const exited: string[] = []
    const next = new SessionManager({ ...deps, onExited: (r) => exited.push(r.id) })
    const row = next.finishAway(store.getSession(s.id)!, { code: 3, signal: null }, { missed: 'last words\r\n', exitedPid: 905, exitedAt: '2026-01-02T03:04:05.000Z' })
    expect(row).toMatchObject({ status: 'exited', exitCode: 3 })
    expect(next.attach(s.id).scrollback).toContain('last words')
    expect(reaped).toContain(s.id)
    // its old pid may be anyone's by now: handed over as an exited leader, never as a live root (QA: stale pid)
    // with its exit time, so the reaper can tell its old group from a later one that reused the number
    expect(reapOpts.find(([id]) => id === s.id)?.[1]).toEqual({ exitedRoots: [{ pid: 905, at: Date.parse('2026-01-02T03:04:05.000Z') }] })
    expect(exited).toEqual([s.id])
  })
})

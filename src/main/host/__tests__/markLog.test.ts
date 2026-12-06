/**
 * QA (feat/session-daemon): after a kill -9 of the app, one shell line could show twice in the reattached scrollback.
 *
 * Cause: the app wrote a terminal's output to the session log at once (16 ms flush) but told the daemon where it was
 * (`mark`) only every 2 s. A crash in between left the log holding output past the daemon's mark, and the reattach
 * appended everything since the mark again. Now the mark carries the log's length at that point (`markLog`): a reattach
 * cuts the log back to it before adding what the process printed since the mark, so nothing is in it twice.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DaemonServer, type DaemonPty } from '../../../daemon/server'
import { daemonSocketPath, type AttachResult, type ProcInfo } from '../../../daemon/protocol'
import { DaemonClient } from '../daemonClient'
import { RemotePty } from '../remote'
import { cutLogBack } from '../../sessions'
import { budget } from '../../../test/timing'

const until = async (fn: () => boolean, ms = budget(3000)): Promise<void> => {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

class FakePty implements DaemonPty {
  static last: FakePty | null = null
  static n = 47000
  pid = ++FakePty.n
  private d: ((s: string) => void)[] = []
  constructor() {
    FakePty.last = this
  }
  onData(cb: (s: string) => void): unknown {
    this.d.push(cb)
    return null
  }
  onExit(): unknown {
    return null
  }
  write(): void {}
  resize(): void {}
  kill(): void {}
  emit(s: string): void {
    for (const cb of this.d) cb(s)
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

async function setup(): Promise<{ socketPath: string; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pml-'))
  dirs.push(dir)
  const socketPath = daemonSocketPath(dir)
  const server = new DaemonServer({ userData: dir, version: '1.0.0', socketPath, spawnPty: () => new FakePty(), spawnPipe: () => null as never, killGroup: () => false, exit: () => undefined, tickMs: 20 })
  servers.push(server)
  await server.listen()
  return { socketPath, dir }
}

async function connect(socketPath: string): Promise<DaemonClient> {
  const c = await DaemonClient.connect(socketPath, { app: '1.0.0' })
  clients.push(c)
  return c
}

const spec = { file: '/bin/zsh', args: [], cwd: '/', env: { PATH: '/bin' }, cols: 80, rows: 24, name: 'xterm-256color' }

describe('QA: a kill -9 of the app between a log write and its mark', () => {
  it('leaves no line twice in the reattached log', async () => {
    const { socketPath, dir } = await setup()
    const log = path.join(dir, 's_1.log')
    fs.writeFileSync(log, '')
    const a = await connect(socketPath)
    const p = RemotePty.spawn(a, 'p1', 's_1', spec, { role: 'pty' })
    await p.whenSpawned
    const got: string[] = []
    // the session manager: what the pty prints goes to the log, then it says how long the log is
    p.onData((d) => {
      got.push(d)
      fs.appendFileSync(log, d)
      p.logged(fs.statSync(log).size)
    })
    FakePty.last!.emit('tick 1\r\n')
    await until(() => got.length === 1)
    p.flushMark()
    // the next line is in the log, its mark is still on its 2 s timer: the app is killed now
    FakePty.last!.emit('tick 2\r\n')
    await until(() => got.length === 2)
    a.close()
    FakePty.last!.emit('tick 3\r\n')

    const b = await connect(socketPath)
    const proc = (await b.request<{ procs: ProcInfo[] }>('list', {})).procs[0]!
    expect(proc).toMatchObject({ mark: 'tick 1\r\n'.length, markLog: 'tick 1\r\n'.length })
    const snap = await b.request<AttachResult>('attach', { procId: 'p1', from: proc.mark })
    expect(snap.out.data).toBe('tick 2\r\ntick 3\r\n')
    // the reattach (SessionManager.reattach / finishAway): cut back to the mark, then what it printed since
    expect(cutLogBack(log, proc.markLog)).toBe(true)
    fs.appendFileSync(log, snap.out.data)
    expect(fs.readFileSync(log, 'utf8')).toBe('tick 1\r\ntick 2\r\ntick 3\r\n')
  })

  it('the mark is where the log is (not past what the session wrote); an older daemon or app without a length cuts nothing', async () => {
    const { socketPath } = await setup()
    const a = await connect(socketPath)
    const p = RemotePty.spawn(a, 'p2', 's_2', spec, { role: 'pty' })
    await p.whenSpawned
    let n = 0
    p.onData(() => void n++)
    FakePty.last!.emit('one\r\n')
    await until(() => n === 1)
    // nothing logged yet: the old behaviour (the mark at what arrived, no length)
    p.flushMark()
    const b = await connect(socketPath)
    const list = async (): Promise<ProcInfo> => (await b.request<{ procs: ProcInfo[] }>('list', {})).procs.find((x) => x.procId === 'p2')!
    await new Promise((r) => setTimeout(r, 30))
    expect(await list()).toMatchObject({ mark: 5, markLog: null })
    expect(cutLogBack('/nonexistent/x.log', null)).toBe(false)
    p.logged(42)
    FakePty.last!.emit('two\r\n')
    await until(() => n === 2)
    // 'two' arrived but is not in the log yet: the mark stays at what the log has
    p.flushMark()
    await new Promise((r) => setTimeout(r, 30))
    expect(await list()).toMatchObject({ mark: 5, markLog: null })
    p.logged(47)
    p.flushMark()
    await new Promise((r) => setTimeout(r, 30))
    expect(await list()).toMatchObject({ mark: 10, markLog: 47 })
    // a stale (lower) mark never moves it back nor changes its length
    a.cast('mark', { procId: 'p2', at: 3, log: 1 })
    // a mark past the ring's end is clamped: its length does not belong to it
    await new Promise((r) => setTimeout(r, 30))
    expect(await list()).toMatchObject({ mark: 10, markLog: 47 })
    FakePty.last!.emit('three\r\n')
    await new Promise((r) => setTimeout(r, 30))
    a.cast('mark', { procId: 'p2', at: 999, log: 5 })
    await new Promise((r) => setTimeout(r, 30))
    expect(await list()).toMatchObject({ mark: 17, markLog: null })
  })

  it('cutLogBack only ever shortens a log', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pml-'))
    dirs.push(dir)
    const f = path.join(dir, 'x.log')
    fs.writeFileSync(f, 'abcdef')
    expect(cutLogBack(f, 10)).toBe(false)
    expect(cutLogBack(f, 6)).toBe(false)
    expect(cutLogBack(f, -1)).toBe(false)
    expect(cutLogBack(f, 4)).toBe(true)
    expect(fs.readFileSync(f, 'utf8')).toBe('abcd')
  })
})

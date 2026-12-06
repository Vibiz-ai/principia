import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { daemonSessionsPath, daemonSocketPath } from '../../../daemon/protocol'
import type { Session } from '../../../shared/types'
import { peerCredPath, settlePending, startSessionDaemon } from '../wire'
import { InAppHost, hostOf } from '../processHost'
import type { PtyLike } from '../../sessions'

const dirs: string[] = []
const kids: ChildProcess[] = []
const servers: net.Server[] = []
afterEach(() => {
  for (const k of kids.splice(0)) k.kill('SIGKILL')
  for (const srv of servers.splice(0)) srv.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pdw-'))
  dirs.push(d)
  return d
}
const log = { info: () => undefined, warn: () => undefined }

describe('session daemon wiring (CLI-FIRST.md §13.3)', () => {
  it('no daemon script (a build without it): sessions run in-app, nothing is kept, status says in-app', async () => {
    const ud = tmp()
    const inApp = new InAppHost(() => ({ pid: 7, onData: () => null, onExit: () => null, write: () => undefined, resize: () => undefined, kill: () => undefined }) as PtyLike)
    const sd = await startSessionDaemon({ userData: ud, mainDir: tmp(), version: '1.0.0', execPath: process.execPath, peerCred: null, settings: () => ({ sessionHost: 'daemon', keepAgentsRunning: true }), inApp, rowOf: () => null, log, capMs: 3000 })
    expect(sd.held).toEqual([])
    expect(sd.keep.size).toBe(0)
    expect(sd.keepOnQuit()).toBe(true)
    expect(hostOf(sd.host.spawnPty('/bin/sh', [], { name: 'x', cols: 80, rows: 24, cwd: '/', env: {} }, { sessionId: 's_1', role: 'pty' }))).toBe('in-app')
    expect(await sd.status()).toMatchObject({ host: 'in-app', daemon: null, newSessions: 'daemon', keepOnQuit: true })
    await sd.host.stop({ keep: false })
  })

  it('the peer addon is looked for in the bundle, then the repo build', () => {
    const res = tmp()
    expect(peerCredPath(tmp(), res, tmp())).toBeNull()
    fs.mkdirSync(path.join(res, 'native'))
    fs.writeFileSync(path.join(res, 'native', 'peercred.node'), '')
    expect(peerCredPath(tmp(), res, tmp())).toBe(path.join(res, 'native', 'peercred.node'))
  })

  it('a daemon that lives but never says hello (stopped, swapping): its sessions are kept, not recovered, and come back only once it is gone', async () => {
    const ud = tmp()
    // a stand-in for the daemon process: its command line is what launch.ts starts (session-daemon.js --user-data <ud>)
    const dir = tmp()
    const script = path.join(dir, 'session-daemon.js')
    fs.writeFileSync(script, 'setInterval(() => {}, 1000)\n')
    const kid = spawn(process.execPath, [script, '--user-data', ud, '--version', '1.0.0'], { stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    kids.push(kid)
    await new Promise((r) => kid.once('spawn', r))
    // what it listens on accepts and never answers (a SIGSTOPped daemon's socket does the same)
    fs.mkdirSync(path.dirname(daemonSocketPath(ud)), { recursive: true, mode: 0o700 })
    const silent = net.createServer(() => undefined)
    servers.push(silent)
    await new Promise<void>((r) => silent.listen(daemonSocketPath(ud), () => r()))
    fs.writeFileSync(daemonSessionsPath(ud, kid.pid!), JSON.stringify({ pid: kid.pid, socket: daemonSocketPath(ud), userData: ud, sessions: ['s_live', 's_gone'] }))

    const rows: Record<string, Pick<Session, 'status'>> = { s_live: { status: 'running' }, s_gone: { status: 'exited' } }
    const inApp = new InAppHost(() => ({ pid: 7, onData: () => null, onExit: () => null, write: () => undefined, resize: () => undefined, kill: () => undefined }) as PtyLike)
    const sd = await startSessionDaemon({ userData: ud, mainDir: tmp(), version: '1.0.0', execPath: process.execPath, peerCred: null, settings: () => ({ sessionHost: 'daemon', keepAgentsRunning: true }), inApp, rowOf: (id) => rows[id] ?? null, log, capMs: 1500 })
    // boot recovery, memory grants, live dirs and tokens leave it alone; an ended row is not kept
    expect([...sd.keep]).toEqual(['s_live'])
    expect([...sd.pending]).toEqual(['s_live'])
    expect(sd.held).toEqual([])

    const lost: string[][] = []
    sd.host.onLost((ids) => lost.push(ids))
    const ended: string[][] = []
    sd.onPendingEnded((ids) => ended.push(ids))
    sd.followPending({ getSession: () => null, sessions: { reattach: (s) => s, finishAway: (s) => s }, chats: null, reopenChannel: () => null, grantOf: () => null, interrupted: () => undefined })
    await new Promise((r) => setTimeout(r, 1300))
    expect(lost).toEqual([])
    expect(ended).toEqual([])
    kid.kill('SIGKILL')
    for (let i = 0; i < 100 && !lost.length; i++) await new Promise((r) => setTimeout(r, 50))
    expect(lost).toEqual([['s_live', 's_gone']])
    // the pending session ended without being taken back: it leaves pending, and its token dies (commands/wire.ts)
    expect(ended).toEqual([['s_live']])
    expect(sd.pending.size).toBe(0)
    await sd.host.stop({ keep: true })
  }, 20_000)

  it('settlePending: every id leaves pending; only those not taken back are reported ended (their tokens die)', () => {
    const pending = new Set(['s_back', 's_done', 's_gone'])
    // the daemon answered for s_back (reattached), s_done (finished while away) and s_other (never pending)
    expect(settlePending(pending, ['s_back', 's_done', 's_other'], ['s_back'])).toEqual(['s_done'])
    expect([...pending]).toEqual(['s_gone'])
    // the same ids again (a second report): nothing new ends
    expect(settlePending(pending, ['s_back', 's_done'], [])).toEqual([])
    expect(settlePending(pending, ['s_gone'], [])).toEqual(['s_gone'])
    expect(pending.size).toBe(0)
  })
})

/**
 * The daemon as its own process (src/main.ts), the way systemd runs it: principiad restarts, the daemon dies hard,
 * handover to a new daemon, SIGTERM.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { DaemonClient, daemonSocketPath, discoverDaemons } from '../src/client.ts'
import { readSessionsFiles } from '../src/sessions.ts'
import { BASE_ENV, collect, pidAlive, tmpDir, until } from './helpers.ts'

const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.ts')
const started: ChildProcess[] = []
const leftovers: number[] = []

function startDaemon(runDir: string): { child: ChildProcess; log: () => string } {
  let log = ''
  const env = { ...process.env }
  delete env.PRINCIPIA_SYSTEMD_RUN
  const child = spawn(process.execPath, [MAIN, '--run-dir', runDir], { env, stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  child.stderr!.on('data', (d) => (log += String(d)))
  started.push(child)
  return { child, log: () => log }
}

async function waitListening(runDir: string, pid: number): Promise<void> {
  await until(() => discoverDaemons(runDir).some((d) => d.pid === pid), `daemon ${pid} listening`)
}

const connect = async (socket: string): Promise<DaemonClient> => DaemonClient.connect(socket, { client: 'principiad-test' })

afterAll(() => {
  for (const c of started) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  for (const pid of leftovers) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
})

describe('the daemon process', () => {
  it('principiad restarts and takes its agents back through the sessions file', async () => {
    const runDir = tmpDir()
    const d = startDaemon(runDir)
    await waitListening(runDir, d.child.pid!)
    const [found] = discoverDaemons(runDir)
    expect(found).toMatchObject({ pid: d.child.pid, socket: daemonSocketPath(runDir), retiring: false })
    const a = await connect(found!.socket)
    const info = await a.request('spawn', { procId: 'agt_a-0', file: '/bin/sh', args: [], cwd: '/tmp', env: { ...BASE_ENV, PS1: '$ ' }, meta: { agentId: 'agt_a' } })
    leftovers.push(info.pid)
    const s = await collect(a, 'agt_a-0')
    a.write('agt_a-0', 'echo before-$((2*3))\n')
    await until(() => s.text().includes('before-6'), 'output')
    a.close()

    // a new principiad: finds the daemon, lists, replays and keeps going
    const [again] = discoverDaemons(runDir)
    const b = await connect(again!.socket)
    const { procs } = await b.request('list', {})
    expect(procs).toMatchObject([{ procId: 'agt_a-0', pid: info.pid, meta: { agentId: 'agt_a' }, exited: null }])
    const r = await collect(b, 'agt_a-0')
    expect(r.text()).toContain('before-6')
    b.write('agt_a-0', 'echo after-$((3*3))\n')
    await until(() => r.text().includes('after-9'), 'output after reattach')

    // SIGTERM (systemctl stop): every process ends, the sessions file goes
    d.child.kill('SIGTERM')
    await until(() => d.child.exitCode !== null, 'daemon exit')
    expect(d.child.exitCode).toBe(0)
    await until(() => !pidAlive(info.pid), 'shell ended')
    expect(readSessionsFiles(runDir)).toEqual([])
    expect(r.exits).toHaveLength(1)
  })

  it('a daemon that died hard leaves orphans; the next daemon reaps them and takes the socket', async () => {
    const runDir = tmpDir()
    const d1 = startDaemon(runDir)
    await waitListening(runDir, d1.child.pid!)
    const a = await connect(daemonSocketPath(runDir))
    // ignores the hangup it gets when the daemon's PTY master goes away, like a CLI that would linger
    const info = await a.request('spawn', { procId: 'orphan', file: '/bin/sh', args: ['-c', 'trap "" HUP TERM; echo up; while :; do sleep 0.1; done'], cwd: '/tmp', env: BASE_ENV })
    leftovers.push(info.pid)
    const s = await collect(a, 'orphan')
    await until(() => s.text().includes('up'), 'started')

    d1.child.kill('SIGKILL')
    await until(() => a.closed, 'connection gone')
    await until(() => d1.child.signalCode !== null, 'daemon dead')
    await new Promise((r) => setTimeout(r, 300))
    expect(pidAlive(info.pid)).toBe(true)
    expect(discoverDaemons(runDir)).toEqual([])
    expect(readSessionsFiles(runDir).map((f) => f.body.pid)).toEqual([d1.child.pid])

    const d2 = startDaemon(runDir)
    await waitListening(runDir, d2.child.pid!)
    expect(pidAlive(info.pid)).toBe(false)
    expect(readSessionsFiles(runDir).map((f) => f.body.pid)).toEqual([d2.child.pid])
    expect(d2.log()).toContain('reaped what a dead daemon left')
    const b = await connect(daemonSocketPath(runDir))
    expect(b.hello.pid).toBe(d2.child.pid)
    expect((await b.request('list', {})).procs).toEqual([])
    b.close()
    d2.child.kill('SIGTERM')
    await until(() => d2.child.exitCode !== null, 'd2 exit')
  })

  it('handover: a retired daemon keeps serving its agents beside the new one and exits when they are done', async () => {
    const runDir = tmpDir()
    const old = startDaemon(runDir)
    await waitListening(runDir, old.child.pid!)
    const a = await connect(daemonSocketPath(runDir))
    const info = await a.request('spawn', { procId: 'long', file: '/bin/sh', args: [], cwd: '/tmp', env: { ...BASE_ENV, PS1: '$ ' } })
    leftovers.push(info.pid)
    expect(await a.request('retire', {})).toEqual({ ok: true, procs: 1 })
    await expect(a.request('spawn', { procId: 'new', file: '/bin/sh', args: [], cwd: '/tmp', env: BASE_ENV })).rejects.toMatchObject({ code: 'unavailable' })
    a.close()

    const fresh = startDaemon(runDir)
    await waitListening(runDir, fresh.child.pid!)
    const found = discoverDaemons(runDir)
    expect(found.map((f) => [f.pid, f.retiring])).toEqual([
      [fresh.child.pid, false],
      [old.child.pid, true],
    ])
    expect(found[1]!.socket).toMatch(/daemon-v2-retired-\d+\.sock$/)

    // a restarted principiad talks to both: spawns on the new one, keeps the old one's agent
    const n = await connect(found[0]!.socket)
    expect(n.hello.retiring).toBe(false)
    const fresh1 = await n.request('spawn', { procId: 'new', file: '/bin/sh', args: ['-c', 'echo fresh'], cwd: '/tmp', env: BASE_ENV })
    leftovers.push(fresh1.pid)
    const o = await connect(found[1]!.socket)
    expect(o.hello.retiring).toBe(true)
    const s = await collect(o, 'long')
    o.write('long', 'echo still-$((5+5))\n')
    await until(() => s.text().includes('still-10'), 'old daemon still serves')

    // its last agent ends and is released: the old daemon goes, with its moved socket and sessions file
    await o.request('signal', { procId: 'long', signal: 'SIGKILL', release: true })
    await until(() => old.child.exitCode !== null, 'retired daemon exits')
    expect(old.child.exitCode).toBe(0)
    expect(fs.existsSync(found[1]!.socket)).toBe(false)
    expect(discoverDaemons(runDir).map((f) => f.pid)).toEqual([fresh.child.pid])
    // the new daemon's socket was not touched by the old one going
    expect((await n.request('status', {})).pid).toBe(fresh.child.pid)
    n.close()
    fresh.child.kill('SIGTERM')
    await until(() => fresh.child.exitCode !== null, 'fresh exit')
  })
})

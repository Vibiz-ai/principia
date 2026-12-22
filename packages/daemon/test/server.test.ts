import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { daemon as P, PrincipiaError } from '@principia/protocol'
import { DaemonServer } from '../src/server.ts'
import { DaemonClient } from '../src/client.ts'
import { loadNodePty } from '../src/pty.ts'
import { readSessionsFiles } from '../src/sessions.ts'
import { BASE_ENV, collect, pidAlive, tmpDir, until } from './helpers.ts'

const spawnPty = loadNodePty()
const servers: DaemonServer[] = []
const clients: DaemonClient[] = []

async function start(o: Partial<ConstructorParameters<typeof DaemonServer>[0]> = {}): Promise<{ server: DaemonServer; runDir: string; exits: number[] }> {
  const runDir = tmpDir()
  const exits: number[] = []
  const server = new DaemonServer({ runDir, version: '2.0.0-test', spawnPty, exit: (c) => exits.push(c), ...o })
  await server.listen()
  servers.push(server)
  return { server, runDir, exits }
}

async function connect(server: DaemonServer, role: 'server' | 'probe' = 'server'): Promise<DaemonClient> {
  const c = await DaemonClient.connect(server.socketPath, { client: 'test', role })
  clients.push(c)
  return c
}

const sh = (procId: string, extra: Partial<P.SpawnSpec> = {}) => ({ procId, file: '/bin/sh', args: [], cwd: '/tmp', env: { ...BASE_ENV, PS1: '$ ' }, ...extra })

afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const s of servers.splice(0)) await s.close({ kill: true })
})

describe('session daemon over its socket', () => {
  it('says hello, keeps its socket 0600, and refuses what it does not know', async () => {
    const { server, runDir } = await start()
    expect(fs.statSync(server.socketPath).mode & 0o777).toBe(0o600)
    expect(fs.statSync(runDir).mode & 0o777).toBe(0o700)
    const c = await connect(server)
    expect(c.hello).toMatchObject({ proto: P.DAEMON_PROTO, daemon: '2.0.0-test', retiring: false })
    expect(c.hello.features).not.toContain('memory-cap')
    expect(c.hello.features).toContain('retire')
    await expect(c.request('nope' as 'status', {})).rejects.toMatchObject({ code: 'unknown_command' })
    await expect(c.request('attach', { procId: 'bad id!' } as never)).rejects.toMatchObject({ code: 'invalid_args' })
    await expect(c.request('attach', { procId: 'missing' })).rejects.toMatchObject({ code: 'not_found' })

    const probe = await connect(server, 'probe')
    expect((await probe.request('status', {})).proto).toBe(P.DAEMON_PROTO)
    await expect(probe.request('list', {})).rejects.toMatchObject({ code: 'forbidden' })

    await expect(DaemonClient.connect(server.socketPath, { client: 'old', proto: 1 })).rejects.toBeInstanceOf(PrincipiaError)
    await expect(DaemonClient.connect(path.join(runDir, 'nothing.sock'), { client: 'x' })).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('a second daemon will not start on a socket a live one answers on', async () => {
    const { runDir } = await start()
    const second = new DaemonServer({ runDir, version: 'x', spawnPty, exit: () => undefined, sessionsFile: false })
    await expect(second.listen()).rejects.toThrow(/already answers/)
  })

  it('spawns a shell, writes, reads back; a new client after the first is gone replays everything', async () => {
    const { server, runDir } = await start()
    const a = await connect(server)
    const info = await a.request('spawn', sh('agt1-0', { env: { ...BASE_ENV, PS1: '$ ', SECRET_TOKEN: 's3cr3t' }, meta: { agentId: 'agt1' } }))
    expect(info).toMatchObject({ procId: 'agt1-0', scope: null, exited: null, meta: { agentId: 'agt1' } })
    expect(pidAlive(info.pid)).toBe(true)
    const seen = await collect(a, 'agt1-0')
    a.write('agt1-0', 'echo hello-$((40+2)) $SECRET_TOKEN\n')
    await until(() => seen.text().includes('hello-42 s3cr3t'), 'the echo')

    // the sessions file names the process, never its env
    const files = readSessionsFiles(runDir)
    expect(files).toHaveLength(1)
    expect(files[0]!.body.procs).toMatchObject([{ procId: 'agt1-0', pid: info.pid, live: true, scope: null }])
    expect(fs.readFileSync(files[0]!.file, 'utf8')).not.toContain('s3cr3t')

    // principiad dies: the shell keeps running
    a.close()
    await until(() => a.closed, 'client closed')
    expect(pidAlive(info.pid)).toBe(true)

    const b = await connect(server)
    const { procs } = await b.request('list', {})
    expect(procs.map((p) => p.procId)).toEqual(['agt1-0'])
    const replay = await collect(b, 'agt1-0', 0)
    expect(replay.start()).toBe(0)
    expect(replay.text()).toContain('hello-42 s3cr3t')
    // and goes on live
    b.write('agt1-0', 'echo again-$((1+1))\n')
    await until(() => replay.text().includes('again-2'), 'live output after replay')
    expect(server.status().clients).toBe(1)
  })

  it('mark lets a client resume from where it saved, with its log length', async () => {
    const { server } = await start()
    const a = await connect(server)
    await a.request('spawn', sh('m1'))
    const s = await collect(a, 'm1')
    a.write('m1', 'echo one-$((0+1))\n')
    await until(() => s.text().includes('one-1'), 'first')
    const at = s.text().length
    a.mark('m1', at, 1234)
    a.write('m1', 'echo two-$((1+1))\n')
    await until(() => s.text().includes('two-2'), 'second')
    a.close()

    const b = await connect(server)
    const [info] = (await b.request('list', {})).procs
    expect(info).toMatchObject({ mark: at, markLog: 1234 })
    const rest = await collect(b, 'm1', info!.mark)
    expect(rest.start()).toBe(at)
    expect(rest.text()).toContain('two-2')
    expect(rest.text()).not.toContain('one-1')
  })

  it('replays a big ring in chunks, and a trimmed ring from what it still keeps', async () => {
    const { server } = await start()
    const a = await connect(server)
    await a.request('spawn', { procId: 'big', file: '/bin/sh', args: ['-c', `head -c ${P.ATTACH_CHUNK + 200_000} /dev/zero | tr '\\0' a; echo; echo END; sleep 0.3`], cwd: '/tmp', env: BASE_ENV })
    await until(async () => (await a.request('list', {})).procs[0]?.exited, 'big output done', 15_000)
    const b = await connect(server)
    const all = await collect(b, 'big')
    const [info] = (await b.request('list', {})).procs
    expect(all.text().length).toBe(info!.out.end)
    expect(all.text().length).toBeGreaterThan(P.ATTACH_CHUNK)
    expect(all.text()).toContain('END')
    expect(all.exits).toHaveLength(1)

    const small = await start({ ringCap: 1000 })
    const c = await connect(small.server)
    await c.request('spawn', { procId: 'trim', file: '/bin/sh', args: ['-c', `head -c 5000 /dev/zero | tr '\\0' b; echo TAIL; sleep 0.3`], cwd: '/tmp', env: BASE_ENV })
    await until(async () => (await c.request('list', {})).procs[0]?.exited, 'trim output done')
    const kept = await collect(c, 'trim', 0)
    const [ti] = (await c.request('list', {})).procs
    expect(ti!.out.end).toBeGreaterThan(5000)
    expect(kept.start()).toBe(ti!.out.end - 1000)
    expect(kept.text().length).toBe(1000)
    expect(kept.text()).toContain('TAIL')
  })

  it('signal escalates SIGTERM to SIGKILL after graceMs; exit is kept until released', async () => {
    const { server } = await start()
    const a = await connect(server)
    const info = await a.request('spawn', { procId: 'stubborn', file: '/bin/sh', args: ['-c', 'trap "" TERM HUP; echo up; while :; do sleep 0.1; done'], cwd: '/tmp', env: BASE_ENV })
    const s = await collect(a, 'stubborn')
    await until(() => s.text().includes('up'), 'started')
    await expect(a.request('release', { procId: 'stubborn' })).rejects.toMatchObject({ code: 'conflict' })
    await expect(a.request('shutdown', { kill: false })).rejects.toMatchObject({ code: 'conflict' })
    await a.request('signal', { procId: 'stubborn', signal: 'SIGTERM', graceMs: 300 })
    await until(() => s.exits.length > 0, 'exit after the grace')
    expect(s.exits[0]).toMatchObject({ signal: 9, oom: false })
    expect(pidAlive(info.pid)).toBe(false)
    // kept with its last output for a principiad that comes back
    const b = await connect(server)
    const later = await collect(b, 'stubborn')
    expect(later.text()).toContain('up')
    expect(later.exits).toHaveLength(1)
    await b.request('release', { procId: 'stubborn' })
    expect((await b.request('list', {})).procs).toEqual([])
    // a released id can be used again
    await b.request('spawn', { procId: 'stubborn', file: '/bin/sh', args: ['-c', 'exit 3'], cwd: '/tmp', env: BASE_ENV })
    const again = await until(async () => (await b.request('list', {})).procs[0]?.exited, 'second run exit')
    expect(again).toMatchObject({ code: 3, oom: false })
  })

  it('release:true forgets a process as soon as it ends; resize and meta stick', async () => {
    const { server } = await start()
    const a = await connect(server)
    await a.request('spawn', sh('r1'))
    await a.request('resize', { procId: 'r1', cols: 200, rows: 50 })
    await a.request('meta', { procId: 'r1', meta: { gen: 2 } })
    expect((await a.request('list', {})).procs[0]).toMatchObject({ cols: 200, rows: 50, meta: { gen: 2 } })
    await a.request('signal', { procId: 'r1', signal: 'SIGKILL', release: true })
    await until(async () => (await a.request('list', {})).procs.length === 0, 'forgotten on exit')
  })

  it('a client that sends no hello is dropped; garbage before hello closes the connection', async () => {
    const { server } = await start()
    const sock = net.connect(server.socketPath)
    await new Promise((r) => sock.once('connect', r))
    sock.write('{"t":"req","id":1,"m":"list"}\n')
    await until(() => sock.destroyed || sock.readableEnded, 'dropped', 3000)
    sock.destroy()
  })

  it('shutdown(kill) ends every process and removes the sessions file', async () => {
    const { server, exits } = await start()
    const a = await connect(server)
    const info = await a.request('spawn', sh('k1'))
    const file = server.sessionsPath()
    expect(fs.existsSync(file)).toBe(true)
    await a.request('shutdown', { kill: true })
    await until(() => exits.length > 0, 'exit called')
    expect(pidAlive(info.pid)).toBe(false)
    expect(fs.existsSync(file)).toBe(false)
    servers.splice(servers.indexOf(server), 1)
  })
})

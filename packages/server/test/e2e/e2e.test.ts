/**
 * END TO END: the real session daemon and the real principiad as separate processes on temp dirs and a temp port,
 * driven through the real `principia` CLI and the HTTP/WS API. The agent is a stand-in script (fake-claude.mjs) that
 * reports state only through `principia hook <Event>`, so no model usage is spent.
 *
 *  1. CLI: add a project from a temp git repo, set a secret env value, launch an agent in a new worktree
 *  2. /v1/stream (WS on the unix socket): state transitions busy -> needs_permission -> busy -> idle
 *  3. the permission approval is decided over HTTP with a paired device's token
 *  4. principiad is SIGKILLed mid-run: the PTY lives on in the daemon; after a restart the agent is still there,
 *     term.attach from 0 replays everything (including what was printed while principiad was dead), and typing works
 *  5. a routine fires on a fake clock (in-process principiad, its own real daemon) and runs the stand-in agent
 *  6. the secret never shows in principiad's logs, the audit table, or approval texts
 * Everything started here is stopped in afterAll.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { DaemonClient as DaemonConn } from '@principia/daemon/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { loadConfig } from '../../src/config.ts'
import { PackagedDaemonClient } from '../../src/daemon/packaged.ts'
import { createPrincipiad, type Principiad } from '../../src/server.ts'
import { FakeClock, gitRepo } from '../helpers.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKGS = join(HERE, '..', '..', '..')
const DAEMON_MAIN = join(PKGS, 'daemon', 'src', 'main.ts')
const SERVER_MAIN = join(PKGS, 'server', 'src', 'main.ts')
const CLI_MAIN = join(PKGS, 'cli', 'src', 'main.ts')
const SECRET = 'sk_live_E2E_s3cret_value_9f8e7d6c'

const procs: ChildProcess[] = []
let root = ''
let bin = ''
let runDir = ''
let dataDir = ''
let port = 0
let serverLog = ''
let principiad: ChildProcess | null = null
let daemon: ChildProcess | null = null

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until<T>(what: string, f: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  let last: unknown
  for (;;) {
    try {
      const v = await f()
      if (v) return v as NonNullable<T>
    } catch (e) {
      last = e
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`)
    await sleep(50)
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8', ...extra }
  return env
}

function startDaemon(dir: string, logName: string): ChildProcess {
  const log = createWriteStream(join(root, logName))
  const p = spawn(process.execPath, ['--no-warnings', DAEMON_MAIN, '--run-dir', dir], { env: baseEnv({ PRINCIPIA_RUN_DIR: dir }), stdio: ['ignore', 'pipe', 'pipe'] })
  p.stdout!.pipe(log)
  p.stderr!.pipe(log)
  procs.push(p)
  return p
}

async function startPrincipiad(): Promise<ChildProcess> {
  const log = createWriteStream(serverLog, { flags: 'a' })
  const p = spawn(process.execPath, ['--no-warnings', SERVER_MAIN], {
    env: baseEnv({
      PRINCIPIA_DATA_DIR: dataDir,
      PRINCIPIA_RUN_DIR: runDir,
      PRINCIPIA_PORT: String(port),
      PRINCIPIA_CLAUDE_BIN: join(bin, 'fake-claude'),
      PRINCIPIA_HOOK_BIN: join(bin, 'principia'),
      PRINCIPIA_DISK_MAX_PCT: '100',
      PRINCIPIA_SERVER_NAME: 'e2e',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  p.stdout!.pipe(log)
  p.stderr!.pipe(log)
  procs.push(p)
  await until('principiad health', async () => (await fetch(`http://127.0.0.1:${port}/v1/health`)).ok)
  await until('principiad socket', () => existsSync(join(runDir, 'principiad-v2.sock')))
  return p
}

/** the real CLI on the server: owner over the unix socket found through PRINCIPIA_RUN_DIR */
function cli(...args: string[]): any {
  const r = spawnSync(process.execPath, ['--no-warnings', CLI_MAIN, ...args, '--json'], { env: baseEnv({ PRINCIPIA_RUN_DIR: runDir }), encoding: 'utf8', timeout: 30_000 })
  if (r.status !== 0) throw new Error(`principia ${args.join(' ')} -> ${r.status}: ${r.stdout}${r.stderr}`)
  return JSON.parse(r.stdout)
}

/** a /v1/stream client on principiad's unix socket (owner) */
class Stream {
  ws: WebSocket
  events: any[] = []
  term = ''
  termStarts: number[] = []
  sizes: { cols: number; rows: number }[] = []
  helloP: Promise<any>
  constructor() {
    this.ws = new WebSocket(`ws+unix:${join(runDir, 'principiad-v2.sock')}:/v1/stream`)
    this.helloP = new Promise((resolve, reject) => {
      this.ws.on('error', reject)
      this.ws.on('message', (raw) => {
        const m = JSON.parse(String(raw))
        if (m.t === 'hello') resolve(m)
        else if (m.t === 'event') this.events.push(m.event.body)
        else if (m.t === 'term.data') {
          this.termStarts.push(m.start)
          this.term += m.data
        } else if (m.t === 'term.size') this.sizes.push({ cols: m.cols, rows: m.rows })
      })
    })
    // the owner on the socket presents the owner token principiad wrote next to it (as the CLI does on its own)
    const token = readFileSync(join(runDir, 'owner.token'), 'utf8').trim()
    this.ws.on('open', () => this.ws.send(JSON.stringify({ t: 'hello', protocol: '2.0', token })))
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m))
  }
  states(agentId: string): string[] {
    const out: string[] = []
    for (const e of this.events) if (e.type === 'agent.updated' && e.agent.id === agentId && out.at(-1) !== e.agent.state) out.push(e.agent.state)
    return out
  }
  close() {
    this.ws.terminate()
  }
}

async function api(token: string, cmd: string, args: unknown, idempotencyKey?: string): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/cmd`, {
    method: 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', 'x-principia-protocol': '2.0' },
    body: JSON.stringify({ cmd, args, ...(idempotencyKey ? { idempotencyKey } : {}) }),
  })
  return res.json()
}

const rawPub = (k: ReturnType<typeof generateKeyPairSync>['publicKey']) => {
  const der = k.export({ format: 'der', type: 'spki' }) as Buffer
  return der.subarray(der.length - 32).toString('base64url')
}

beforeAll(async () => {
  // short base path: unix socket paths are limited to ~104 bytes on macOS
  root = mkdtempSync(join(tmpdir(), 'pe2e-'))
  bin = join(root, 'bin')
  runDir = join(root, 'run')
  dataDir = join(root, 'data')
  serverLog = join(root, 'principiad.log')
  mkdirSync(bin)
  mkdirSync(runDir, { mode: 0o700 })
  writeFileSync(join(bin, 'principia'), `#!/bin/sh\nexec "${process.execPath}" --no-warnings "${CLI_MAIN}" "$@"\n`)
  chmodSync(join(bin, 'principia'), 0o755)
  copyFileSync(join(HERE, 'fake-claude.mjs'), join(bin, 'fake-claude'))
  chmodSync(join(bin, 'fake-claude'), 0o755)
  port = await freePort()
  daemon = startDaemon(runDir, 'daemon.log')
  await until('daemon socket', () => existsSync(join(runDir, 'daemon-v2.sock')))
  principiad = await startPrincipiad()
}, 60_000)

afterAll(async () => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGTERM')
  await sleep(500)
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL')
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('end to end: daemon + principiad + CLI + stand-in agent', () => {
  let projectId = ''
  let agentId = ''
  let stream: Stream
  let deviceToken = ''

  it('launches an agent through the CLI and sees its states over /v1/stream; an approval is decided over HTTP', async () => {
    const repo = gitRepo(root)
    projectId = cli('project', 'add', '--args', JSON.stringify({ name: 'E2E', path: repo })).id
    cli('project', 'env', 'set', '--args', JSON.stringify({ projectId, key: 'E2E_SECRET', value: SECRET }))

    // a paired device (the phone/web path): pairing starts on the server's CLI, completes over HTTP
    const start = cli('device', 'pair', 'start', '--args', JSON.stringify({ name: 'e2e phone' }))
    const sign = generateKeyPairSync('ed25519')
    const box = generateKeyPairSync('x25519')
    const done = await api('', 'device.pair.complete', {
      pairingId: start.pairingId,
      secret: start.qr.secret,
      name: 'e2e phone',
      platform: 'ios',
      signPublicKey: rawPub(sign.publicKey),
      boxPublicKey: rawPub(box.publicKey),
    }, 'pair-e2e-0001')
    expect(done.status).toBe('ok')
    deviceToken = done.result.token

    stream = new Stream()
    await stream.helloP
    stream.send({ t: 'sub', topics: ['agent', 'approval'] })
    await sleep(100)

    const agent = cli('agent', 'launch', '--args', JSON.stringify({ projectId, prompt: 'ask-permission please', worktree: 'new', name: 'e2e-agent' }))
    agentId = agent.id
    expect(agent.state).toBe('busy')
    stream.send({ t: 'term.attach', agentId, from: 0 })

    // needs_permission -> decided over HTTP with the device token
    const approval = await until('permission approval', () => stream.events.find((e) => e.type === 'approval.created' && e.approval.agentId === agentId)?.approval)
    expect(approval.detail).not.toContain(SECRET)
    await until('needs_permission', () => stream.states(agentId).includes('needs_permission'))
    const decided = await api(deviceToken, 'approval.decide', { approvalId: approval.id, decision: 'approve' }, 'decide-e2e-0001')
    expect(decided.status).toBe('ok')

    await until('PERMISSION allow on the terminal', () => stream.term.includes('PERMISSION allow'))
    await until('idle', () => cli('agent', 'get', '--args', JSON.stringify({ agentId })).state === 'idle')
    await until('idle on the stream', () => stream.states(agentId).at(-1) === 'idle')
    const states = stream.states(agentId)
    expect(states.slice(states.indexOf('needs_permission'))).toEqual(['needs_permission', 'busy', 'idle'])
    expect(stream.term).toContain('FAKE-CLAUDE START')
    expect(stream.sizes[0]).toEqual({ cols: 120, rows: 40 })
    // the worktree is a real git worktree with its own port
    const wts = cli('worktree', 'list', '--args', JSON.stringify({ projectId }))
    expect(wts.items[0].port).toBeGreaterThan(0)
  }, 60_000)

  it('killing principiad mid-run loses nothing: the PTY lives on and reattaches with replay', async () => {
    const before = cli('agent', 'get', '--args', JSON.stringify({ agentId }))
    expect(before.procId).toBeTruthy()
    stream.close()
    principiad!.kill('SIGKILL')
    await until('principiad dead', () => principiad!.exitCode !== null || principiad!.signalCode !== null)

    // while principiad is dead the daemon still runs the agent, which keeps printing
    const probe = await DaemonConn.connect(join(runDir, 'daemon-v2.sock'), { client: 'e2e probe', role: 'probe' })
    const st = await probe.request('status', {})
    probe.close()
    expect(st.procs.find((p) => p.procId === before.procId)?.live).toBe(true)
    await sleep(1200)

    principiad = await startPrincipiad()
    const after = await until('agent back', () => {
      const a = cli('agent', 'get', '--args', JSON.stringify({ agentId }))
      return a.procId === before.procId ? a : null
    })
    expect(after.state).not.toBe('interrupted')

    // reattach from 0: the whole output is there once, in order, including ticks printed while principiad was down
    stream = new Stream()
    await stream.helloP
    stream.send({ t: 'sub', topics: ['agent'] })
    stream.send({ t: 'term.attach', agentId, from: 0 })
    await until('replay', () => stream.term.includes('FAKE-CLAUDE START') && /tick \d+/.test(stream.term))
    expect(stream.termStarts[0]).toBe(0)
    expect(stream.term.match(/FAKE-CLAUDE START/g)).toHaveLength(1)
    const ticks = [...stream.term.matchAll(/tick (\d+)/g)].map((m) => Number(m[1]))
    expect(ticks.length).toBeGreaterThan(3)
    for (let i = 1; i < ticks.length; i++) expect(ticks[i]).toBe(ticks[i - 1]! + 1)

    // and the agent is still drivable: a message typed through principiad -> daemon -> PTY
    cli('agent', 'send', '--args', JSON.stringify({ agentId, text: 'hello again' }))
    await until('reply after restart', () => stream.term.includes('DONE hello again'))
    // principiad's own terminal log has the output from its downtime too
    const logs = readFileSync(join(dataDir, 'agents', agentId, `term-g1.log`), 'utf8')
    expect(logs).toContain(`tick ${ticks[2]}`)
  }, 60_000)

  it('a reboot (daemon and principiad both die) resumes the mid-task agent with --resume and a note', async () => {
    cli('agent', 'send', '--args', JSON.stringify({ agentId, text: 'long-task now' }))
    await until('mid-task', () => stream.term.includes('LONG TASK RUNNING') && cli('agent', 'get', '--args', JSON.stringify({ agentId })).state === 'busy')
    const before = cli('agent', 'get', '--args', JSON.stringify({ agentId }))
    stream.close()
    // the machine goes down: everything dies at once
    principiad!.kill('SIGKILL')
    daemon!.kill('SIGKILL')
    await until('both dead', () => (principiad!.exitCode !== null || principiad!.signalCode !== null) && (daemon!.exitCode !== null || daemon!.signalCode !== null))
    // and comes back: a new daemon (it reaps what the dead one left), then principiad
    daemon = startDaemon(runDir, 'daemon-after-reboot.log')
    await until('daemon socket again', async () => {
      try {
        const c = await DaemonConn.connect(join(runDir, 'daemon-v2.sock'), { client: 'e2e probe', role: 'probe', timeoutMs: 500 })
        c.close()
        return true
      } catch {
        return false
      }
    })
    principiad = await startPrincipiad()
    const after = await until('resumed', () => {
      const a = cli('agent', 'get', '--args', JSON.stringify({ agentId }))
      return a.procId && a.procId !== before.procId ? a : null
    })
    expect(after.procId).toBe(`${agentId}-g2`)
    stream = new Stream()
    await stream.helloP
    stream.send({ t: 'term.attach', agentId, from: 0 })
    await until('resumed output', () => stream.term.includes('FAKE-CLAUDE RESUMED') && stream.term.includes('reboot'))
    expect(stream.term).toContain(`FAKE-CLAUDE RESUMED ${before.sessionId}`)
    await until('idle after resume', () => cli('agent', 'get', '--args', JSON.stringify({ agentId })).state === 'idle')
  }, 60_000)

  // needs `pnpm build` (packages/web/dist); principiad serves it from there by default
  it.skipIf(!existsSync(join(PKGS, 'web', 'dist', 'index.html')))('serves the web client from the same origin', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`)
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(html.toLowerCase()).toContain('<!doctype html>')
  })

  it('runs a routine on a fake clock (in-process principiad with its own real daemon)', async () => {
    const run2 = join(root, 'r2')
    mkdirSync(run2, { mode: 0o700 })
    startDaemon(run2, 'daemon2.log')
    await until('daemon 2 socket', () => existsSync(join(run2, 'daemon-v2.sock')))
    const clock = new FakeClock('2026-12-18T07:59:00.000Z') // 08:59 in Madrid
    const port2 = await freePort()
    const config = loadConfig(
      { PRINCIPIA_RUN_DIR: run2, PRINCIPIA_PORT: String(port2) },
      { dataDir: join(root, 'data2'), claudeBin: join(bin, 'fake-claude'), hookBin: join(bin, 'principia'), jitterMaxS: 0, diskMaxUsedPct: 100, webDir: null },
    )
    const d2 = new PackagedDaemonClient({ runDir: run2, socketPath: config.daemonSocketPath })
    await d2.ready
    let srv: Principiad | null = null
    try {
      srv = await createPrincipiad({ config, daemon: d2, clock, logLevel: 'warn' })
      await srv.listen()
      const owner = { kind: 'owner' as const, deviceId: null }
      const call = async (cmd: string, args: unknown) => {
        const r = (await srv!.dispatcher.handle({ cmd, args, idempotencyKey: `k-${cmd}-${Math.random()}`, wait: 0 }, owner)).body as any
        if (r.status !== 'ok') throw new Error(JSON.stringify(r))
        return r.result
      }
      const p = await call('project.add', { name: 'R', path: gitRepo(root) })
      const routine = await call('routine.create', { projectId: p.id, name: 'digest', prompt: 'morning digest', trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'Europe/Madrid' } })
      expect(routine.nextRunAt).toBe('2026-12-18T08:00:00.000Z')
      await srv.tick(clock.now())
      expect((await call('agent.list', {})).items).toHaveLength(0)
      clock.set('2026-12-18T08:00:20.000Z')
      // a tick that finds another tick still running (the one listen() starts) returns at once without work, so
      // keep ticking until the slot fires (on a slower box the first tick is still in its hourly chores here)
      const agents = await until('routine agent', async () => {
        await srv!.tick(clock.now())
        await sleep(100)
        const items = (await call('agent.list', {})).items
        return items.length ? items : null
      })
      expect(agents).toHaveLength(1)
      await until('routine agent idle', () => srv!.services.agents.get(agents[0].id).state === 'idle')
      const runs = (await call('run.list', { routineId: routine.id })).items
      expect(runs).toHaveLength(1)
      expect((await call('routine.get', { routineId: routine.id })).nextRunAt).toBe('2026-12-19T08:00:00.000Z')
      // the same tick again never double-fires
      await srv.tick(clock.now())
      expect((await call('run.list', { routineId: routine.id })).items).toHaveLength(1)
      await call('agent.stop', { agentId: agents[0].id })
    } finally {
      await srv?.close()
    }
  }, 60_000)

  it('the secret never reaches principiad logs, the audit table or approval texts', async () => {
    const log = readFileSync(serverLog, 'utf8')
    expect(log.length).toBeGreaterThan(0)
    expect(log).not.toContain(SECRET)
    const db = new DatabaseSync(join(dataDir, 'principia.db'), { readOnly: true })
    try {
      const audit = db.prepare('SELECT args FROM audit').all() as { args: string | null }[]
      expect(audit.length).toBeGreaterThan(0)
      for (const r of audit) expect(r.args ?? '').not.toContain(SECRET)
      for (const r of db.prepare('SELECT title, detail FROM approvals').all() as { title: string; detail: string }[]) expect(r.title + r.detail).not.toContain(SECRET)
      for (const r of db.prepare('SELECT title, body FROM inbox').all() as { title: string; body: string }[]) expect(r.title + r.body).not.toContain(SECRET)
    } finally {
      db.close()
    }
    // the agent itself did get it (injected at spawn only)
    expect(stream.term).toContain('WORKING')
  })
})

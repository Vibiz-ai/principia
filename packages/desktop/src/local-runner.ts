/**
 * Runs "This Mac" (see local-server.ts for the design): starts the session daemon (detached) and principiad (a
 * child), waits for /v1/health, pairs the app with it once, restarts principiad if it dies, and stops it on quit.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { DaemonClient, daemonSocketPath, discoverDaemons } from '@principia/daemon/client'
import {
  DEFAULT_LOCAL_PORT,
  cliShimScript,
  ensureDeviceToken,
  findOnPath,
  localPaths,
  nodeRuntime,
  pickPort,
  resolveLoginPath,
  serverEnv,
  type CmdCall,
  type LocalPaths,
  type LocalServerState,
  type LocalStatus,
  type TokenRecord,
} from './local-server.ts'

export interface RunnerOptions {
  userData: string
  /** folder with bin/principiad.mjs, bin/daemon.mjs, bin/principia.mjs and modules/node-pty */
  serverRoot: string
  webDir: string | null
  execPath: string
  /** the Keychain-encrypted store (token record) */
  store: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }
  /** the saved port, if any (kept stable so the window's CSP rarely changes) */
  preferredPort?: number
  onState(s: LocalServerState): void
  log(msg: string): void
}

const TOKEN_KEY = 'principia.local.device'
const MAX_LOG = 5 * 1024 * 1024

export function isPortFree(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = net.createServer()
    s.once('error', () => res(false))
    s.listen(port, '127.0.0.1', () => s.close(() => res(true)))
  })
}

const run = (file: string, args: string[], timeoutMs: number): Promise<string> =>
  new Promise((res, rej) => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', env: { ...process.env, TERM: 'dumb' } }, (err, stdout) => (err ? rej(err) : res(stdout)))
  })

const executable = (f: string): boolean => {
  try {
    accessSync(f, constants.X_OK)
    return statSync(f).isFile()
  } catch {
    return false
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** a log file opened for appending; rotated to .1 past 5 MB */
function openLog(file: string): number {
  try {
    if (statSync(file).size > MAX_LOG) renameSync(file, `${file}.1`)
  } catch {
    /* none yet */
  }
  return openSync(file, 'a', 0o600)
}

function tail(file: string, lines = 12): string {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n')
  } catch {
    return ''
  }
}

function postJson(o: { socketPath?: string; port?: number; path: string; body: unknown; token: string | null; timeoutMs?: number }): Promise<{ status: number; body: unknown }> {
  return new Promise((res, rej) => {
    const data = JSON.stringify(o.body)
    const req = http.request(
      {
        ...(o.socketPath ? { socketPath: o.socketPath } : { host: '127.0.0.1', port: o.port }),
        path: o.path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(data),
          'x-principia-protocol': '2.0',
          ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        },
        timeout: o.timeoutMs ?? 10_000,
      },
      (r) => {
        const chunks: Buffer[] = []
        r.on('data', (c: Buffer) => chunks.push(c))
        r.on('end', () => {
          try {
            res({ status: r.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          } catch (e) {
            rej(e instanceof Error ? e : new Error(String(e)))
          }
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', rej)
    req.end(data)
  })
}

function cmdCall(target: { socketPath?: string; port?: number }, token: string | null): CmdCall {
  return async (cmd, args) => {
    const { body } = await postJson({ ...target, path: '/v1/cmd', token, body: { cmd, args, idempotencyKey: `desktop:${randomUUID()}` } })
    const b = body as { status: string; result?: unknown; error?: { code: string; message: string } }
    return b.status === 'ok' ? { ok: true, result: b.result } : { ok: false, error: b.error ?? { code: b.status, message: b.status } }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export class LocalRunner {
  readonly paths: LocalPaths
  private o: RunnerOptions
  private enabled = false
  private status: LocalStatus = 'off'
  private error: string | null = null
  private port: number | null = null
  private child: ChildProcess | null = null
  private record: TokenRecord | null = null
  private stopping = false
  private failures = 0
  private starting: Promise<void> | null = null

  constructor(o: RunnerOptions) {
    this.o = o
    this.paths = localPaths(o.userData, process.getuid?.() ?? 501)
    try {
      this.record = JSON.parse(o.store.getItem(TOKEN_KEY) ?? 'null') as TokenRecord | null
    } catch {
      this.record = null
    }
  }

  state(): LocalServerState {
    return {
      enabled: this.enabled,
      status: this.status,
      url: this.status === 'running' && this.port ? `http://127.0.0.1:${this.port}` : null,
      port: this.port,
      error: this.error,
      logFile: this.paths.logFile,
      cliShim: this.paths.cliShim,
      deviceId: this.record?.deviceId ?? null,
    }
  }

  /** the app's device token, only while running */
  token(): string | null {
    return this.status === 'running' ? (this.record?.token ?? null) : null
  }

  private set(status: LocalStatus, error: string | null = null): void {
    this.status = status
    this.error = error
    this.o.onState(this.state())
  }

  /** picks (and keeps) the port before the window loads, so its CSP can name it */
  async choosePort(): Promise<number> {
    if (this.port && (this.child || (await isPortFree(this.port)))) return this.port
    if (!this.child) this.killStale()
    this.port = await pickPort(this.o.preferredPort ?? DEFAULT_LOCAL_PORT, isPortFree)
    return this.port
  }

  async enable(): Promise<void> {
    this.enabled = true
    this.failures = 0
    return this.kick()
  }

  private kick(): Promise<void> {
    if (!this.starting) this.starting = this.start().finally(() => (this.starting = null))
    return this.starting
  }

  async disable(): Promise<void> {
    this.enabled = false
    await this.starting?.catch(() => {})
    await this.stop()
    this.set('off')
  }

  private async start(): Promise<void> {
    this.stopping = false
    this.set('starting')
    try {
      const p = this.paths
      for (const d of [p.dataDir, p.binDir]) mkdirSync(d, { recursive: true, mode: 0o700 })
      mkdirSync(p.runDir, { recursive: true, mode: 0o700 })
      chmodSync(p.runDir, 0o700)
      const home = process.env.HOME ?? ''
      const { path, fromShell } = await resolveLoginPath({ shell: process.env.SHELL, home, current: process.env.PATH, run })
      if (!fromShell) this.o.log('local server: the login shell did not give its PATH; using the usual folders')
      const rt = nodeRuntime(this.o.execPath, process.env.PRINCIPIA_DESKTOP_NODE)
      const bin = (n: string) => join(this.o.serverRoot, 'bin', n)
      for (const n of ['principiad.mjs', 'daemon.mjs', 'principia.mjs']) if (!existsSync(bin(n))) throw new Error(`the app is missing ${bin(n)} (rebuild it)`)
      writeFileSync(p.cliShim, cliShimScript({ runtimeFile: rt.file, runtimeEnv: rt.env, cliScript: bin('principia.mjs'), runDir: p.runDir }), { mode: 0o755 })
      chmodSync(p.cliShim, 0o755)
      const find = (n: string) => findOnPath(n, path, executable)
      const port = await this.choosePort()
      const env = serverEnv({
        paths: p,
        port,
        path,
        webDir: this.o.webDir,
        nodePath: join(this.o.serverRoot, 'modules'),
        runtimeEnv: rt.env,
        base: process.env,
        bins: { claude: find('claude'), codex: find('codex'), gh: find('gh'), vibiz: find('vibiz') },
        serverName: `This Mac (${hostname().replace(/\.local$/, '')})`,
      })
      await this.ensureDaemon(rt.file, bin('daemon.mjs'), env)
      await this.spawnServer(rt.file, bin('principiad.mjs'), env, port)
      this.record = await ensureDeviceToken({
        stored: this.record,
        http: (t) => cmdCall({ port }, t),
        owner: cmdCall({ socketPath: join(p.runDir, 'principiad-v2.sock') }, readFileSync(join(p.runDir, 'owner.token'), 'utf8').trim()),
        name: 'Principia 2 app (this Mac)',
      })
      this.o.store.setItem(TOKEN_KEY, JSON.stringify(this.record))
      this.failures = 0
      this.set('running')
      this.o.log(`local server: running on 127.0.0.1:${port}`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      this.o.log(`local server: ${msg}`)
      await this.stop()
      this.set('error', msg)
    }
  }

  /** a live daemon from an earlier run (agents still running) is reused; otherwise one starts, detached */
  private async ensureDaemon(file: string, script: string, env: Record<string, string>): Promise<void> {
    const runDir = this.paths.runDir
    const live = (() => {
      try {
        return discoverDaemons(runDir).filter((d) => !d.retiring)
      } catch {
        return []
      }
    })()
    if (live.length) {
      this.o.log(`local server: reusing the session daemon (pid ${live[0]!.pid})`)
      return
    }
    const fd = openLog(this.paths.daemonLogFile)
    try {
      const d = spawn(file, [script, '--run-dir', runDir], { detached: true, stdio: ['ignore', fd, fd], env, cwd: this.paths.dataDir })
      d.unref()
    } finally {
      closeSync(fd)
    }
    const sock = daemonSocketPath(runDir)
    const end = Date.now() + 15_000
    while (Date.now() < end) {
      try {
        const c = await DaemonClient.connect(sock, { client: 'principia-desktop', role: 'probe', timeoutMs: 1000 })
        c.close()
        return
      } catch {
        await sleep(200)
      }
    }
    throw new Error(`the session daemon did not start:\n${tail(this.paths.daemonLogFile)}`)
  }

  /** a principiad left over from a crash of the app (its pid file) */
  private killStale(): void {
    try {
      const pid = Number(readFileSync(this.paths.pidFile, 'utf8'))
      if (pid > 1 && alive(pid)) {
        process.kill(pid, 'SIGTERM')
        this.o.log(`local server: stopped a leftover principiad (pid ${pid})`)
      }
    } catch {
      /* none */
    }
  }

  private async spawnServer(file: string, script: string, env: Record<string, string>, port: number): Promise<void> {
    for (let i = 0; i < 50 && !(await isPortFree(port)); i++) await sleep(100)
    const fd = openLog(this.paths.logFile)
    let child: ChildProcess
    try {
      child = spawn(file, [script], { stdio: ['ignore', fd, fd], env, cwd: this.paths.dataDir })
    } finally {
      closeSync(fd)
    }
    this.child = child
    writeFileSync(this.paths.pidFile, String(child.pid ?? ''), { mode: 0o600 })
    let exited = false
    child.once('exit', (code, signal) => {
      exited = true
      if (this.child === child) this.child = null
      if (this.stopping || !this.enabled) return
      this.o.log(`local server: principiad exited (${signal ?? code})`)
      if (this.status !== 'running') return
      // it died while running: start it again, a few times
      this.failures++
      if (this.failures > 5) return this.set('error', `principiad keeps exiting:\n${tail(this.paths.logFile)}`)
      this.set('starting')
      setTimeout(() => {
        if (this.enabled && !this.child) void this.kick()
      }, 2000 * this.failures)
    })
    const end = Date.now() + 30_000
    while (Date.now() < end) {
      if (exited) throw new Error(`principiad exited at start:\n${tail(this.paths.logFile)}`)
      try {
        const r = await fetch(`http://127.0.0.1:${port}/v1/health`)
        const b = (await r.json()) as { ok?: boolean; protocol?: string }
        if (b.ok && b.protocol) return
      } catch {
        /* not yet */
      }
      await sleep(250)
    }
    throw new Error(`principiad did not answer on 127.0.0.1:${port}:\n${tail(this.paths.logFile)}`)
  }

  /**
   * Stops principiad. The daemon keeps running while it holds live agents (they go on; the next start re-attaches
   * them); with nothing running it is stopped too.
   */
  async stop(): Promise<void> {
    this.stopping = true
    const c = this.child
    this.child = null
    if (c && c.exitCode === null && c.signalCode === null) {
      const gone = new Promise<void>((r) => c.once('exit', () => r()))
      c.kill('SIGTERM')
      const t = setTimeout(() => c.kill('SIGKILL'), 5000)
      await gone
      clearTimeout(t)
    }
    try {
      unlinkSync(this.paths.pidFile)
    } catch {
      /* none */
    }
    try {
      const c2 = await DaemonClient.connect(daemonSocketPath(this.paths.runDir), { client: 'principia-desktop', role: 'probe', timeoutMs: 1500 })
      const st = (await c2.request('status', {}, 3000)) as { pid: number; procs: Array<{ live: boolean }> }
      c2.close()
      const running = st.procs.filter((p) => p.live).length
      if (running === 0) process.kill(st.pid, 'SIGTERM')
      else this.o.log(`local server: ${running} agent(s) keep running in the session daemon (pid ${st.pid})`)
    } catch {
      /* no daemon */
    }
  }
}

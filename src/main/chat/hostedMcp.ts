/**
 * Principia's own tools for a cloud chat (docs/CLOUD-CHATS.md, "Principia's tools"). A chat on this Mac gets its MCP
 * servers (`hive`: the main chat's hq_* tools, workflows, the company tools; memory; connections) from `--mcp-config`
 * files the CLI spawns. A cloud chat's CLI runs on the cloud, where those servers, and the Principia they talk to, do not
 * exist. So this Mac hosts them: the CLI is told their names in `initialize` (`sdkMcpServers`), and every MCP message it
 * sends (`control_request` `mcp_message`) comes down the chat socket; here it goes to the same stdio server a local chat
 * would run, and the reply goes back up. The logic stays on the Mac, one copy, the same for both. With the Mac asleep
 * the chat keeps working; only these tools wait for it.
 *
 * Pure apart from the spawner (tests pass a fake).
 */
import { spawn as nodeSpawn } from 'node:child_process'
import fs from 'node:fs'

export interface StdioServer {
  command: string
  args: string[]
  env?: Record<string, string>
}

/** The values after a variadic flag (`--flag a b`, `--flag=a`), up to the next flag. */
function flagValues(args: readonly string[], flag: string): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a.startsWith(`${flag}=`)) out.push(a.slice(flag.length + 1))
    else if (a === flag) for (let j = i + 1; j < args.length && !args[j]!.startsWith('--'); j++) out.push(args[j]!)
  }
  return out
}

/**
 * The stdio MCP servers and pre-allowed tool names in a local chat's argv. A `--mcp-config` value is a file or inline
 * JSON; anything unreadable or not stdio is skipped. Pure apart from `read`.
 */
export function hostedServers(args: readonly string[], read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): { servers: Record<string, StdioServer>; allowed: Set<string> } {
  const servers: Record<string, StdioServer> = {}
  for (const v of flagValues(args, '--mcp-config')) {
    let cfg: unknown
    try {
      cfg = JSON.parse(v.trimStart().startsWith('{') ? v : read(v))
    } catch {
      continue
    }
    const list = (cfg as { mcpServers?: unknown } | null)?.mcpServers
    if (!list || typeof list !== 'object') continue
    for (const [name, raw] of Object.entries(list as Record<string, unknown>)) {
      const s = raw as { type?: unknown; command?: unknown; args?: unknown; env?: unknown }
      if (!s || (s.type !== undefined && s.type !== 'stdio') || typeof s.command !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) continue
      const env = s.env && typeof s.env === 'object' ? Object.fromEntries(Object.entries(s.env as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string')) : undefined
      servers[name] = { command: s.command, args: Array.isArray(s.args) ? s.args.filter((x): x is string => typeof x === 'string') : [], ...(env ? { env } : {}) }
    }
  }
  const allowed = new Set(flagValues(args, '--allowedTools').flatMap((v) => v.split(/[,\s]+/)).filter((t) => t.startsWith('mcp__')))
  return { servers, allowed }
}

export interface McpChild {
  stdin: { write(s: string): unknown; end(): unknown } | null
  stdout: { on(e: 'data', cb: (d: Buffer | string) => void): unknown } | null
  stderr?: { on(e: 'data', cb: (d: Buffer | string) => void): unknown } | null
  on(e: 'exit', cb: (code: number | null) => void): unknown
  on(e: 'error', cb: (err: Error) => void): unknown
  kill(sig?: NodeJS.Signals): unknown
}
export type McpSpawn = (command: string, args: string[], opts: { env: Record<string, string> }) => McpChild

const defaultSpawn: McpSpawn = (command, args, opts) => nodeSpawn(command, args, { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as McpChild

/** an authoring write waits for the founder's click (up to 3300 s in the hive server): longer than that */
export const HOSTED_CALL_MS = 60 * 60_000

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; result?: unknown; error?: unknown }

class Running {
  private buf = ''
  private pending = new Map<string, (r: Rpc) => void>()
  dead = false
  constructor(
    readonly child: McpChild,
    private name: string,
    private log?: HostedMcpDeps['log']
  ) {
    child.stdout?.on('data', (d) => this.onData(String(d)))
    child.stderr?.on('data', () => undefined) // diagnostics only; draining keeps the pipe from filling
    const gone = (why: string): void => {
      if (this.dead) return
      this.dead = true
      for (const [id, done] of this.pending) done({ jsonrpc: '2.0', id: idOf(id), error: { code: -32000, message: `Principia's ${this.name} tools stopped (${why}). Try again.` } })
      this.pending.clear()
    }
    child.on('exit', (code) => gone(`exit ${code ?? 'signal'}`))
    child.on('error', (e) => gone(e.message))
  }
  private onData(s: string): void {
    this.buf += s
    let nl: number
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      if (!line) continue
      let m: Rpc
      try {
        m = JSON.parse(line) as Rpc
      } catch {
        continue
      }
      if (m.id === undefined || m.id === null) continue // a notification from the server: the cloud CLI doesn't need it
      if (m.method) {
        // a request from the server to its client (roots, sampling): not offered
        this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Not supported' } })
        continue
      }
      const done = this.pending.get(String(m.id))
      if (done) {
        this.pending.delete(String(m.id))
        done(m)
      }
    }
  }
  write(m: unknown): boolean {
    try {
      this.child.stdin?.write(`${JSON.stringify(m)}\n`)
      return true
    } catch (e) {
      this.log?.warn('hosted mcp: write failed', { server: this.name, error: String(e) })
      return false
    }
  }
  call(m: Rpc, timeoutMs: number, setTimer: (fn: () => void, ms: number) => unknown, clearTimer: (t: unknown) => void): Promise<Rpc> {
    const key = String(m.id)
    return new Promise((resolve) => {
      const t = setTimer(() => {
        if (this.pending.delete(key)) resolve({ jsonrpc: '2.0', id: m.id, error: { code: -32001, message: 'Principia did not answer in time.' } })
      }, timeoutMs)
      this.pending.set(key, (r) => {
        clearTimer(t)
        resolve(r)
      })
      if (!this.write(m)) {
        this.pending.delete(key)
        clearTimer(t)
        resolve({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Principia could not reach its tools.' } })
      }
    })
  }
}

const idOf = (k: string): string | number => (/^-?\d+$/.test(k) ? Number(k) : k)

export interface HostedMcpDeps {
  servers: Record<string, StdioServer>
  /** tool names the local chat has pre-allowed (`--allowedTools`): the cloud chat doesn't ask for them either */
  allowed: ReadonlySet<string>
  /** the session's own environment (a local chat's servers inherit it) */
  env: Record<string, string>
  spawn?: McpSpawn
  /** a server process started for this chat (the reaper adopts it: its session token works from it, it dies with it) */
  onSpawn?(pid: number): void
  log?: { warn(m: string, d?: Record<string, unknown>): void }
  timeoutMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

/** One cloud chat process's hosted servers: started on their first message, stopped with the process. */
export class HostedMcp {
  private running = new Map<string, Running>()
  private closed = false
  constructor(private d: HostedMcpDeps) {}

  names(): string[] {
    return Object.keys(this.d.servers)
  }
  allows(tool: string): boolean {
    return this.d.allowed.has(tool)
  }

  /** One MCP message from the cloud CLI; resolves with the JSON-RPC reply (a notification gets an empty one). */
  async message(server: string, msg: unknown): Promise<unknown> {
    const m = (msg && typeof msg === 'object' ? msg : {}) as Rpc
    const spec = this.d.servers[server]
    const isRequest = m.id !== undefined && m.id !== null
    if (!spec || this.closed) {
      if (!isRequest) return { jsonrpc: '2.0', result: {}, id: 0 }
      return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: spec ? 'This chat has ended.' : `Unknown server: ${server}` } }
    }
    let r = this.running.get(server)
    if (!r || r.dead) {
      const child = (this.d.spawn ?? defaultSpawn)(spec.command, spec.args, { env: { ...this.d.env, ...(spec.env ?? {}) } })
      const pid = (child as { pid?: number }).pid
      if (typeof pid === 'number' && pid > 0) this.d.onSpawn?.(pid)
      r = new Running(child, server, this.d.log)
      this.running.set(server, r)
    }
    if (!isRequest) {
      r.write(m)
      return { jsonrpc: '2.0', result: {}, id: 0 }
    }
    return r.call(m, this.d.timeoutMs ?? HOSTED_CALL_MS, this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms)), this.d.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))
  }

  close(): void {
    this.closed = true
    for (const r of this.running.values()) {
      try {
        r.child.stdin?.end()
        r.child.kill('SIGTERM')
      } catch {
        /* gone */
      }
    }
    this.running.clear()
  }
}

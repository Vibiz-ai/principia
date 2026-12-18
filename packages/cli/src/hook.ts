/**
 * The hook shims. They run inside an agent's own process tree, so they must be fast and must never break the agent:
 *
 *   principia hook <Event>   Claude Code hook: JSON on stdin -> POST /v1/hook {agentId, source:'claude', payload}
 *   principia notify <json>  Codex notify: JSON as the last argv -> POST /v1/hook {agentId, source:'codex', payload}
 *
 * Fail open: any problem (no server, bad JSON, timeout, error answer) exits 0 with nothing on stdout. Every event
 * finishes within HOOK_BUDGET_MS. The one exception is PermissionRequest, which is how a phone approval reaches the
 * tool call: it waits up to PERMISSION_HOOK_WAIT_S for the owner and prints the decision; on no decision (or any
 * failure) it prints nothing, which leaves Claude Code's own prompt in the terminal ("ask").
 *
 * Nothing but a permission decision is ever printed: Claude Code adds a hook's stdout to the context for some events.
 */
import { AGENT_ENV, API_PATHS, HookReply, PERMISSION_HOOK_WAIT_S } from '@principia/protocol'
import { exchange, type Endpoint, type Env } from './transport.ts'

/** The most any hook but PermissionRequest may hold the agent. */
export const HOOK_BUDGET_MS = 2000
/** PermissionRequest: the server's own wait plus a margin for the round trip. */
export const PERMISSION_BUDGET_MS = (PERMISSION_HOOK_WAIT_S + 10) * 1000

/** The hard deadline main.ts arms before loading anything. */
export function hookDeadlineMs(argv: string[]): number {
  return argv[0] === 'hook' && argv[1] === 'PermissionRequest' ? PERMISSION_BUDGET_MS : HOOK_BUDGET_MS
}

export interface HookIo {
  env: Env
  /** the whole of stdin, or a promise of it */
  readStdin: (timeoutMs: number) => Promise<string>
  write: (s: string) => void
  /** overrides for tests */
  budgetMs?: number
}

function hookEndpoint(env: Env): { ep: Endpoint; agentId: string } | null {
  const url = env[AGENT_ENV.url]
  const agentId = env[AGENT_ENV.agentId]
  if (!url || !agentId) return null
  const token = env[AGENT_ENV.token]
  return { ep: { kind: 'http', url, ...(token ? { token } : {}) }, agentId }
}

async function post(ep: Endpoint, body: unknown, timeoutMs: number): Promise<HookReply | null> {
  if (timeoutMs <= 0) return null
  const raw = await exchange(ep, 'POST', API_PATHS.hook, JSON.stringify(body), timeoutMs)
  if (raw.status < 200 || raw.status >= 300) return null
  const parsed = HookReply.safeParse(JSON.parse(raw.body))
  return parsed.success ? parsed.data : null
}

/** `principia hook <event>`. Always resolves to exit code 0. */
export async function runHook(event: string | undefined, io: HookIo): Promise<number> {
  const started = Date.now()
  const isPermission = event === 'PermissionRequest'
  const budget = io.budgetMs ?? (isPermission ? PERMISSION_BUDGET_MS : HOOK_BUDGET_MS)
  // keep a little of the budget for process exit
  const left = (): number => budget - (Date.now() - started) - 150
  try {
    const target = hookEndpoint(io.env)
    if (!target) return 0
    const text = await io.readStdin(Math.min(1000, Math.max(0, left())))
    const payload = JSON.parse(text) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 0
    const p = payload as Record<string, unknown>
    if (typeof p.hook_event_name !== 'string' && event) p.hook_event_name = event
    const reply = await post(target.ep, { agentId: target.agentId, source: 'claude', payload: p }, left())
    if (p.hook_event_name === 'PermissionRequest' && reply?.permission && reply.permission.behavior !== 'ask') {
      const decision = {
        behavior: reply.permission.behavior,
        ...(reply.permission.message ? { message: reply.permission.message } : {}),
      }
      io.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }) + '\n')
    }
  } catch {
    // fail open
  }
  return 0
}

/** `principia notify <json>` (Codex passes the JSON as the last argument). Always resolves to exit code 0. */
export async function runNotify(argv: string[], io: Omit<HookIo, 'readStdin' | 'write'>): Promise<number> {
  const started = Date.now()
  const budget = io.budgetMs ?? HOOK_BUDGET_MS
  try {
    const target = hookEndpoint(io.env)
    const last = argv[argv.length - 1]
    if (!target || !last) return 0
    const payload = JSON.parse(last) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 0
    await post(target.ep, { agentId: target.agentId, source: 'codex', payload }, budget - (Date.now() - started) - 150)
  } catch {
    // fail open
  }
  return 0
}

/** Reads all of process.stdin, giving up (with what it has) after timeoutMs. */
export function readProcessStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin
    if (stdin.isTTY) {
      resolve('')
      return
    }
    const chunks: Buffer[] = []
    const done = (): void => {
      clearTimeout(timer)
      stdin.removeAllListeners('data')
      stdin.pause()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const timer = setTimeout(done, timeoutMs)
    stdin.on('data', (c: Buffer) => chunks.push(c))
    stdin.once('end', done)
    stdin.once('error', done)
  })
}

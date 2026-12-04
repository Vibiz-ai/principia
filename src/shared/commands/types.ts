/**
 * CLI-FIRST.md §1.2: one command layer. A command is a typed adapter over an IPC channel (or a composite function in
 * main); every client (Mac UI, CLI, MCP, phone, Slack runs, cloud chats) ends in the same dispatch().
 * Shared and pure: no Node, no Electron.
 */
import type { InvokeChannel } from '../ipc'
import type { Id } from '../types'

/** agent: agents and humans; human: the founder (CLI, phone) only; ui: the Mac window only, never in the CLI */
export type Audience = 'agent' | 'human' | 'ui'
export type Risk = 'read' | 'write' | 'irreversible'
export const APPROVAL_KINDS = ['money', 'customer_email', 'public_post', 'delete', 'use_key', 'publish_code', 'routine', 'terminal'] as const
export type ApprovalKind = (typeof APPROVAL_KINDS)[number]
/**
 * founder: the founder only. general: founder + General, across every business (headlines and starting work).
 * business: the caller's own business (founder and General may name one). mine: only what the caller is or started.
 * any: app-wide facts with no business data (status, version).
 */
export type Scope = 'founder' | 'general' | 'business' | 'mine' | 'any'

export type CommandTarget = { channel: InvokeChannel } | { composite: string }

/** A named flag of a composite command (channel commands take their request's fields; agent-context lists both). */
export interface FlagSpec {
  /** the args key (camelCase); the CLI spells it --kebab-case */
  name: string
  type: 'string' | 'number' | 'boolean' | 'json'
  required?: boolean
  description: string
  /** allowed values */
  enum?: readonly string[]
}

export interface CommandSpec {
  /** ['task', 'create'] */
  path: readonly string[]
  summary: string
  target: CommandTarget
  audience: Audience
  scope: Scope
  risk: Risk
  /** required when risk === 'irreversible' */
  approval?: ApprovalKind
  /** an approval only when an agent (not the founder) calls it, e.g. agents writing routines (§11 workflow) */
  agentApproval?: ApprovalKind
  /** General may run this business command for any business (doc: "B (General: any)") */
  general?: boolean
  /** a Slack run may run this write (doc §4: slack draft, task create, forum read) */
  slack?: boolean
  /**
   * General may run this `mine` command on any chat or session of any business (read a chat, send to it, stop it,
   * wait for it), not only on what it started. Business callers keep `mine`.
   */
  generalAny?: boolean
  /** streams several lines over the socket (`watch`); not an MCP tool */
  stream?: boolean
  /** named flags of a composite (channel commands: their request schema) */
  flags?: readonly FlagSpec[]
  /**
   * The short form of a channel command's request (`task create "Fix it" --brief …` -> `{ task: {…} }`). Returns the
   * args unchanged when they are already the full request. Pure.
   */
  expand?(args: Record<string, unknown>): Record<string, unknown>
  /** counts against depth / concurrency / spend (§8.2) */
  startsAgent?: boolean
  /** §8.2 for a command that starts agent work only when this request key is true (`business file-task --start`) */
  startsAgentIf?: string
  /**
   * §11 "B (agents: M)": a business caller (agent, task, Slack run) gets only its own rows of this list: `session` rows
   * are sessions (their id), `owner` rows name the session / run / step they belong to (asks). Founder and General: all.
   */
  listMine?: 'session' | 'owner'
  /** paged (§8.1); native = the handler takes the limit itself */
  list?: { defaultLimit: number; maxLimit: number; native?: boolean }
  /** the kind of ids that carry no prefix, by top-level arg key (e.g. `{ id: 'history' }`: a conversation UUID); a kind that is no entity (`{ id: 'request' }`) keeps the key from being read as one */
  idKinds?: Readonly<Record<string, string>>
  /**
   * Commands whose request is a union over `key` (memory vault, memory proposals): the ops that only read, the ops only
   * the founder runs, and the ops that need an approval when anyone else calls. Any op not listed in `read` is a write.
   */
  ops?: { key: string; read: readonly string[]; founder?: readonly string[]; agentApproval?: Readonly<Record<string, ApprovalKind>> }
  /** names of positional args, in order (the CLI maps argv onto them) */
  positional?: readonly string[]
  /** the last positional takes every remaining word as a list (`project add <folder> [<folder>…]`), not joined text */
  variadic?: boolean
  /** the inverse command when one exists (§7) */
  undo?: string
  examples?: readonly string[]
  notes?: readonly string[]
}

// ---------- callers (§3.1) ----------

export type PersonId = 'founder' | (string & {})
export type Caller =
  | { kind: 'founder'; via: 'ui' | 'cli' | 'phone'; personId: PersonId }
  | { kind: 'general'; sessionId: Id | null; runId?: Id | null; stepId?: Id | null; personId: PersonId }
  | { kind: 'agent'; companyId: Id; sessionId: Id | null; agentId: Id | null; runId: Id | null; stepId: Id | null; personId: PersonId }
  | { kind: 'task'; companyId: Id; taskId: Id; runId: Id | null; stepId: Id | null; sessionId?: Id | null; personId: PersonId }
  | { kind: 'slack'; companyId: Id; runId: Id | null; sessionId: Id | null; stepId?: Id | null; triggerId: Id | null; personId: PersonId }
export type CallerKind = Caller['kind']

export const FOUNDER_UI: Caller = { kind: 'founder', via: 'ui', personId: 'founder' }
export const FOUNDER_PHONE: Caller = { kind: 'founder', via: 'phone', personId: 'founder' }
export const FOUNDER_CLI: Caller = { kind: 'founder', via: 'cli', personId: 'founder' }

/** "founder/ui", "agent:co_x/s_y", "task:co_x/t_1" (audit and meta.caller). */
export function callerLabel(c: Caller): string {
  switch (c.kind) {
    case 'founder':
      return `founder/${c.via}`
    case 'general':
      return `general/${c.sessionId ?? c.stepId ?? c.runId ?? '-'}`
    case 'agent':
      return `agent:${c.companyId}/${c.sessionId ?? c.stepId ?? c.runId ?? c.agentId ?? '-'}`
    case 'task':
      return `task:${c.companyId}/${c.taskId}`
    case 'slack':
      return `slack:${c.companyId}/${c.runId ?? c.sessionId ?? c.triggerId ?? '-'}`
  }
}
/** The business a caller belongs to (null: founder or General, who may name any). */
export function callerCompany(c: Caller): Id | null {
  return c.kind === 'agent' || c.kind === 'task' || c.kind === 'slack' ? c.companyId : null
}
export const isFounder = (c: Caller): c is Extract<Caller, { kind: 'founder' }> => c.kind === 'founder'

// ---------- the wire (§2) ----------

export interface CallEnvelope {
  v: 1
  /** '1.<minor>' of the client */
  schema?: string
  /** ['task','create'] or a channel ('tasks:create') */
  command: readonly string[] | string
  args?: unknown
  requestId?: string
  cursor?: string
  limit?: number
  /** block up to this many seconds for an approval */
  wait?: number
  /** the founder's CLI confirms an irreversible command */
  yes?: boolean
  /** approval timeout in seconds (60..86400) */
  approvalTimeoutS?: number
  /** the token, on transports that carry one (socket) */
  token?: string
}

export interface CallMeta {
  command: string
  requestId: string | null
  caller: string
  schema: string
  nextCursor?: string | null
  truncated?: boolean
  /** what to do next when the answer was cut (a smaller --limit, the next cursor) */
  hint?: string | null
  replayed?: boolean
  warning?: string | null
  auditId?: string | null
}
export interface ApprovalCard {
  id: Id
  kind: ApprovalKind
  summary: string
  expiresAt: string
  askId: Id | null
}
export type CallResult =
  | { ok: true; result: unknown; meta: CallMeta; status?: undefined }
  | { ok: true; status: 'waiting_for_you'; approval: ApprovalCard; meta: CallMeta }
  | { ok: true; status: 'in_progress'; meta: CallMeta }
  | { ok: false; error: { code: string; message: string; hint?: string; errors?: unknown }; meta: CallMeta }

/** CLI exit codes (§2). */
/** §9: the reason on a watch stream's closing line when Principia quits or restarts (the CLI exits unreachable). */
export const STREAM_APP_CLOSING = 'app_closing'

export const EXIT = { ok: 0, error: 1, usage: 2, waiting: 3, version: 4, forbidden: 5, unreachable: 6, timeout: 7, denied: 8 } as const

export function exitCodeOf(r: CallResult): number {
  if (r.ok) return r.status === 'waiting_for_you' ? EXIT.waiting : EXIT.ok
  switch (r.error.code) {
    case 'version_mismatch':
      return EXIT.version
    case 'forbidden':
    case 'peer_refused':
    case 'token_expired':
      return EXIT.forbidden
    case 'bad_request':
    case 'unknown_command':
    case 'validation':
      return EXIT.usage
    case 'approval_denied':
    case 'approval_expired':
      return EXIT.denied
    case 'wait_timeout':
      return EXIT.timeout
    case 'unreachable':
      return EXIT.unreachable
    default:
      return EXIT.error
  }
}

export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

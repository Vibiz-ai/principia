/**
 * CLI-FIRST.md §2: ONE call path. Every client ends here:
 *   caller -> audience -> args (zod) -> scope -> rate -> idempotency -> limits -> approval -> handler
 *   -> bounded output -> audit -> envelope
 * The Mac window calls through `ui()` as founder/ui (its results and errors unchanged), the phone through `phone()` as
 * founder/phone, the socket (CLI, later MCP) through `call()` with a session token. No Electron imports.
 */
import { randomBytes } from 'node:crypto'
import { HiveError } from '../../shared/errors'
import type { InvokeChannel } from '../../shared/ipc'
import { byChannel, byPath, channelOf, closestPaths, compositeOf, isUiOnly, isUiOnlyWrite, pathKey } from '../../shared/commands/registry'
import type { ApprovalKind, CallEnvelope, CallMeta, CallResult, Caller, CommandSpec } from '../../shared/commands/types'
import { callerCompany, callerLabel, FOUNDER_PHONE, FOUNDER_UI, REQUEST_ID_RE } from '../../shared/commands/types'
import { COMMAND_SCHEMA, COMMAND_SCHEMA_STRING, parseSchema } from '../../shared/commands/version'
import { effectiveSpec, refusal } from '../../shared/commands/access'
import { KeyedRateLimit } from '../remote/auth'
import type { DB } from '../db'
import { runInCall, type CallContext } from './context'
import { checkScope, fillCompany, filterMine, filterVisible, onlyOwnBusiness, ownerIdsOf, type ScopeDecision, type ScopeHost } from './scope'
import { guardAgentArgs } from './guards'
import { argsHash, Requests } from './requests'
import { Audit, auditArgs, type AuditOutcome, type UndoSpec } from './audit'
import { Approvals, clampTimeout, FULL_DETAIL_KINDS, FULL_ARGS_MAX, type ApprovalRow } from './approvals'
import { Limits } from './limits'
import { Tokens, type TokenInfo } from './tokens'
import { AGENT_MAX_BYTES, bound, cursorAfterBound, decodeCursor, FOUNDER_MAX_BYTES, limitOf, page } from './paging'
import { UNDO } from './undo'
import { needsPresence, TERMINAL_CONFIRM_S, TERMINAL_TRUST_COMMAND, TERMINAL_TRUST_MAX_MIN, trustSkipsCard } from '../../shared/commands/presence'
import { formatCommand } from '../../shared/commands/argv'
import type { People } from './people'
import type { FieldKind } from './schemaShape'
import type { Repo } from '../../shared/types'
import { PERSONAL_COMPANY_ID } from '../../shared/company'

/** How a call arrived. `caller` = in-process clients that already know who calls (tests, MCP in main, Slack runs). */
/** A streaming command's line writer (`watch` over the socket); onClose runs when the client goes away. */
export interface StreamSink {
  write(line: unknown): void
  onClose(fn: () => void): void
  /** ends the stream from this side (a slow reader, a revoked token): a last line says why, then the client is let go */
  close?(reason: string): void
}

export type Transport =
  | { kind: 'socket'; token: string | null; peerPid?: number | null; stream?: StreamSink }
  | { kind: 'caller'; caller: Caller; tokenId?: string | null; depth?: number; ownerId?: string | null; stream?: StreamSink; signal?: AbortSignal; raw?: RawSink; bound?: Bound; rate?: string }
  | { kind: 'founder-cli' }

/**
 * An in-process transport's copy of a composite's full answer before the command layer shapes it (the browser tools'
 * images for the principia-browser server, which hands them on as MCP image blocks). Never set from outside main.
 */
export type RawSink = (value: unknown) => void
/**
 * What an in-process transport's own token bound the call to, beyond its caller (a browser grant's tabs: a Forum
 * conversation's run uses that conversation's tabs). Set only by main's own servers, never from a request.
 */
export interface Bound {
  browserScope?: string
}

export interface CompositeCtx {
  caller: Caller
  token: TokenInfo | null
  layer: CommandLayer
  spec: CommandSpec
  decision: ScopeDecision
  /** the envelope's paging and wait (composites that page or wait themselves) */
  env: Pick<CallEnvelope, 'limit' | 'cursor' | 'wait'>
  /** a streaming command's writer (socket only) */
  stream?: StreamSink
  /** aborts when the caller is gone (the socket client closed, the MCP call was canceled): stop waiting */
  signal?: AbortSignal
  /** the transport's copy of the full answer (RawSink) */
  raw?: RawSink
  /** what the transport's token is bound to (Bound) */
  bound?: Bound
  /** the caller's token id, also when an approved call runs without the token at hand (§3.3 terminal trust) */
  tokenId?: string | null
  /** set when this run is the one the founder approved on a card */
  approvalId?: string | null
}
export type Composite = (args: Record<string, unknown>, ctx: CompositeCtx) => Promise<unknown> | unknown

/**
 * What a call by anyone but the founder runs instead of a channel's window handler, when the agent path differs (a
 * workflow run goes through the author broker's run grants). Gets the parsed, scope-checked request.
 */
export type AgentRoute = (req: unknown, ctx: { caller: Caller; depth: number; ownerId: string | null; companyId: string | null }) => Promise<unknown> | unknown

/** Checks that a socket peer may use a token (§3.3); throws peer_refused. Absent: the check is unavailable. */
export type PeerCheck = (token: TokenInfo, peerPid: number | null | undefined) => Promise<void>

export interface LayerDeps {
  db: DB
  /** the registered handler, validated (invokeLocal) */
  invoke(channel: InvokeChannel, req: unknown): Promise<unknown>
  /** zod parse of a channel's request (parseRequest) */
  parse(channel: InvokeChannel, raw: unknown): unknown
  /** where this channel's request takes a companyId ([] top level, ['task'] one down), or null */
  takesCompany(channel: InvokeChannel): string[] | null
  /** the top-level fields of a channel's request (schemaShape topFields); null = not one object, take it as it is */
  fieldsOf?(channel: InvokeChannel): Map<string, FieldKind> | null
  scopeHost: ScopeHost
  tokens: Tokens
  approvals: Approvals
  requests: Requests
  audit: Audit
  limits: Limits
  composites?: Record<string, Composite>
  /** by channel: the agent path, for callers other than the founder */
  agentRoutes?: Partial<Record<string, AgentRoute>>
  peerCheck?: PeerCheck | null
  /** whether the socket peer check is on ('ok') or the addon is missing ('unavailable'); `status` reports it */
  peerStatus?: () => 'ok' | 'unavailable'
  /** the business's display name for cards */
  companyName?(id: string): string | null
  /** a business by its id, name (any case) or a unique part of its name; null = none; throws when several match */
  companyIdOf?(nameOrId: string): string | null
  redact?(s: string): string
  now?(): number
  /** channels the phone may reach (remote/api.ts PHONE_CHANNELS) */
  phoneChannels?: ReadonlySet<string>
  /** §12.3: the people who may act; every call checks (person, caller). Absent: the founder only (tests). */
  people?: People
  log?: { warn(m: string, meta?: Record<string, unknown>): void; error?(m: string, meta?: Record<string, unknown>): void }
}

/** The caller's abort: the transport's own signal, else one that fires when its socket stream closes. */
function signalOf(who: Resolved): AbortSignal {
  if (who.signal) return who.signal
  const ac = new AbortController()
  who.stream?.onClose(() => ac.abort())
  return ac.signal
}

/**
 * A composite that takes `business` (business ask; the hq_start_chat alias): it is the business, so it goes where
 * --business goes (companyId) and is resolved and scope-checked the same way. `business ask --business Acme "do it"`
 * keeps its one positional as the prompt (the composite reads it).
 */
export function liftBusiness(spec: CommandSpec, args: unknown): unknown {
  // a composite's `business` (its own flag, or the one its MCP tool takes for --business: flags.ts inputSchemaOf)
  if (channelOf(spec) || !spec.flags) return args
  if (!spec.flags.some((f) => f.name === 'business') && spec.scope !== 'business') return args
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args
  const a = args as Record<string, unknown>
  if (typeof a.business !== 'string' || a.companyId !== undefined) return args
  const { business, ...rest } = a
  return { ...rest, companyId: business }
}

/** Moves a top-level companyId to where the request takes it (['task'] -> task.companyId), unless one is there. */
export function nestCompany(args: unknown, at: string[] | null): unknown {
  if (!at || !at.length || !args || typeof args !== 'object' || Array.isArray(args)) return args
  const a = { ...(args as Record<string, unknown>) }
  const co = a.companyId
  if (typeof co !== 'string') return args
  let target = a
  for (const k of at) {
    const inner = target[k]
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return args
    target = target[k] = { ...(inner as Record<string, unknown>) }
  }
  if (target.companyId === undefined || target.companyId === null) target.companyId = co
  delete a.companyId
  return a
}

const fail = (code: string, message: string, meta: CallMeta, hint?: string, errors?: unknown): CallResult => ({
  ok: false,
  error: { code, message, ...(hint ? { hint } : {}), ...(errors ? { errors } : {}) },
  meta
})
export const newRequestId = (): string => `r_${randomBytes(9).toString('base64url')}`

/**
 * §5: a channel command's own refusal, checked before an approval card is raised, so the founder is never asked to
 * approve a call that can only fail (the handler keeps the same check).
 */
const CHANNEL_PRECHECKS: Readonly<Record<string, (req: Record<string, unknown>, db: DB) => void>> = {
  'worktree remove': (req, db) => {
    const id = typeof req.id === 'string' ? req.id : null
    if (!id) return
    let r: { run_id: string; status: string } | undefined
    try {
      r = db.prepare('SELECT run_id, status FROM worktrees WHERE id = ?').get(id) as typeof r
    } catch {
      return
    }
    if (!r) return
    if (r.run_id.startsWith('task_') && r.status === 'active') throw new HiveError('conflict', 'This worktree belongs to a task. Remove it with principia task work remove --id <task> (the task\'s own worktree)')
    if (r.status === 'active' || r.status === 'creating') throw new HiveError('conflict', 'The run is still using this worktree')
  }
}

interface Resolved {
  caller: Caller
  token: TokenInfo | null
  depth: number
  ownerId: string | null
  /** the token id when the token itself is not at hand (an approved call runs under the asker's token) */
  tokenId?: string | null
  stream?: StreamSink
  signal?: AbortSignal
  raw?: RawSink
  bound?: Bound
  /** an in-process server's rate key (its token's owner): the same caps as a socket token */
  rate?: string
}

/** The founder's token from a paired terminal (`principia login`): founder/cli, reached through a token. */
export function isPairedTerminal(who: { caller: Caller; token: TokenInfo | null }): boolean {
  return !!who.token && who.caller.kind === 'founder' && who.caller.via === 'cli'
}

const isWindow = (c: Caller): boolean => c.kind === 'founder' && c.via === 'ui'

/**
 * §12.4: what the window's writes keep in cmd_requests. Only the status: the answer itself went to the window and is
 * not kept for `request show` or a replay, so a paired terminal (whose token any process of the user can read) cannot
 * fetch what only the window may see (a phone pairing link, a secret's metadata). An error keeps its code and message.
 */
export function statusOnly(r: CallResult): CallResult {
  if (!r.ok || !('result' in r)) return r
  return { ...r, result: null, meta: { ...r.meta, warning: WINDOW_RESULT_NOT_KEPT } } as CallResult
}
/** Fields that would hold a key's value: dropped from every keys answer (a handler that ever returned one, too). */
const KEY_VALUE_FIELDS = new Set(['value', 'plaintext', 'secret', 'text'])
export function namesOnly(v: unknown, depth = 0): unknown {
  if (depth > 4 || !v || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map((x) => namesOnly(x, depth + 1))
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !KEY_VALUE_FIELDS.has(k)).map(([k, x]) => [k, namesOnly(x, depth + 1)]))
}
export const WINDOW_RESULT_NOT_KEPT = 'A Mac window action: only its status is kept, not its answer.'

export class CommandLayer {
  /** §2 step 6: per token, 30 calls/s burst and 600/min */
  private burst = new KeyedRateLimit(30, 1000)
  /** when each caller's last rate_limited refusal was audited */
  private rateAudited = new Map<string, number>()
  private minute = new KeyedRateLimit(600, 60_000)
  /** a paired terminal's confirm cards: approval id -> the request, kept in memory only */
  private terminalArgs = new Map<string, unknown>()
  /** §3.3: paired terminals the founder trusted with a tap: token id -> until (ms). Memory only, default none. */
  private trusted = new Map<string, number>()
  private readonly now: () => number

  constructor(readonly d: LayerDeps) {
    this.now = d.now ?? Date.now
    d.approvals.setRunner((a) => this.runApproved(a))
    // denied or expired with nobody waiting: the request row and the audit say so (request show)
    d.approvals.on('changed', (v: { id: string; status: string }) => {
      if (v.status !== 'pending' && v.status !== 'approved') this.terminalArgs.delete(v.id)
      if (v.status !== 'denied' && v.status !== 'expired') return
      const a = d.approvals.get(v.id)
      if (a) this.recordApprovalOutcome(a)
    })
  }

  // ---------- the Mac window (founder/ui) ----------

  /**
   * Electron IPC re-pointed here (§1 rule 2). The request was validated by handle(); `run` is the handler with its
   * sender. Results and errors are exactly the handler's. Writes are audited (with their undo); reads are not (the
   * window refetches on every data:changed).
   */
  async ui<T>(channel: string, req: unknown, run: () => Promise<T> | T): Promise<T> {
    const base = byChannel(channel)
    const spec = base ? effectiveSpec(base, req) : null
    const write = !!spec && spec.risk !== 'read'
    const command = spec ? pathKey(spec.path) : channel
    const ctx: CallContext = { caller: FOUNDER_UI, command, requestId: null, depth: 0, tokenId: null, ownerId: null, auditId: null }
    if (!write && !spec && isUiOnlyWrite(channel)) return this.uiOnlyWrite(channel, req, ctx, run)
    if (!write) return runInCall(ctx, run)
    // the same steps call() takes for the founder (§13.6): scope (the founder's is the business the request names),
    // a request id recorded like the CLI's (`request show <id>`), the audit row with its undo. Not paged: the window's
    // own lists are whole.
    const t0 = this.now()
    const requestId = newRequestId()
    ctx.requestId = requestId
    let companyId: string | null | undefined
    try {
      companyId = checkScope(spec, FOUNDER_UI, req, this.d.scopeHost, (s) => {
        const ch = channelOf(s)
        return ch ? this.d.takesCompany(ch) : null
      }).companyId ?? undefined
    } catch {
      companyId = undefined
    }
    const meta: CallMeta = { command, requestId, caller: callerLabel(FOUNDER_UI), schema: COMMAND_SCHEMA_STRING }
    const record = (status: 'done' | 'failed', r: CallResult): void => {
      try {
        this.d.requests.finish('founder', requestId, status, statusOnly(r))
      } catch (e) {
        this.d.log?.warn('commands: request record failed', { e: String(e) })
      }
    }
    try {
      this.d.requests.begin('founder', requestId, command, argsHash(command, req), FOUNDER_UI.personId)
    } catch (e) {
      this.d.log?.warn('commands: request record failed', { e: String(e) })
    }
    const before = await this.undoBefore(spec, req)
    try {
      const result = await runInCall(ctx, run)
      this.safeAudit({ caller: FOUNDER_UI, spec, channel, req, outcome: 'ok', t0, requestId, companyId, undo: this.undoOf(spec, req, before) })
      record('done', { ok: true, result: result === undefined ? null : result, meta } as CallResult)
      return result
    } catch (e) {
      const err = HiveError.from(e)
      this.safeAudit({ caller: FOUNDER_UI, spec, channel, req, outcome: 'error', errorCode: err.code, t0, requestId, companyId })
      record('failed', { ok: false, error: { code: err.code, message: err.message }, meta } as CallResult)
      throw e
    }
  }

  /** A window-only write (UI_ONLY_WRITES): no command spec, so no undo or scope; audited under its channel (§13.6). */
  private async uiOnlyWrite<T>(channel: string, req: unknown, ctx: CallContext, run: () => Promise<T> | T): Promise<T> {
    const t0 = this.now()
    // a pasted image's bytes are not activity: its size is
    const args =
      req && typeof req === 'object' && !Array.isArray(req)
        ? Object.fromEntries(Object.entries(req as Record<string, unknown>).map(([k, v]) => [k, v instanceof Uint8Array ? { bytes: v.byteLength } : v]))
        : req
    try {
      const result = await runInCall(ctx, run)
      // onboarding:launch names the business it created only in its answer
      const made = result && typeof result === 'object' ? (result as { companyId?: unknown }).companyId : undefined
      this.safeAudit({ caller: FOUNDER_UI, spec: null, channel, command: channel, req: args, outcome: 'ok', t0, ...(typeof made === 'string' ? { companyId: made } : {}) })
      return result
    } catch (e) {
      this.safeAudit({ caller: FOUNDER_UI, spec: null, channel, command: channel, req: args, outcome: 'error', errorCode: HiveError.from(e).code, t0 })
      throw e
    }
  }

  // ---------- the phone (founder/phone) ----------

  /** The Phone API's fixed channels (REMOTE.md RA3), as the founder. Writes are audited; errors are thrown. */
  async phone(channel: InvokeChannel, req: unknown): Promise<unknown> {
    if (this.d.phoneChannels && !this.d.phoneChannels.has(channel)) throw new HiveError('forbidden', `${channel} is not on the phone`)
    const base = byChannel(channel)
    const spec = base ? effectiveSpec(base, req) : null
    const ctx: CallContext = { caller: FOUNDER_PHONE, command: spec ? pathKey(spec.path) : channel, requestId: null, depth: 0, tokenId: null, ownerId: null, auditId: null }
    const write = !!spec && spec.risk !== 'read'
    const t0 = this.now()
    try {
      const r = await runInCall(ctx, () => this.d.invoke(channel, req))
      if (write) this.safeAudit({ caller: FOUNDER_PHONE, spec, channel, req, outcome: 'ok', t0 })
      return r
    } catch (e) {
      if (write) this.safeAudit({ caller: FOUNDER_PHONE, spec, channel, req, outcome: 'error', errorCode: HiveError.from(e).code, t0 })
      throw e
    }
  }

  /**
   * §6: the recorded outcome of a finished write under this request id, when scope can no longer resolve its ids. Same
   * principal, same command, same args (as hashed after the agent guards); a running or unknown request is not replayed.
   */
  private replayFinished(spec: CommandSpec, who: Resolved, requestId: string | undefined, req: unknown): CallResult | null {
    if (spec.risk === 'read' || !requestId || !REQUEST_ID_RE.test(requestId)) return null
    let row
    try {
      row = this.d.requests.get(this.principalOf(who), requestId)
    } catch {
      return null
    }
    if (!row || !row.outcome || row.status === 'running' || row.command !== pathKey(spec.path)) return null
    const hashes = new Set([argsHash(row.command, req)])
    try {
      hashes.add(argsHash(row.command, guardAgentArgs(spec, who.caller, req, requestId)))
    } catch {
      /* the guard refuses these args: only the unguarded hash */
    }
    if (!hashes.has(row.argsHash)) return null
    return { ...row.outcome, meta: { ...row.outcome.meta, requestId, replayed: true } } as CallResult
  }

  // ---------- every other client: the full pipeline ----------

  async call(env: CallEnvelope, transport: Transport): Promise<CallResult> {
    const t0 = this.now()
    const commandName = Array.isArray(env.command) ? env.command.join(' ') : String(env.command ?? '')
    const meta: CallMeta = { command: commandName, requestId: env.requestId ?? null, caller: 'unknown', schema: COMMAND_SCHEMA_STRING, warning: null }

    // 1. envelope + version
    if (!env || env.v !== 1) return fail('bad_request', 'Unknown envelope version', meta)
    if (env.schema) {
      const s = parseSchema(env.schema)
      if (!s) return fail('version_mismatch', `Schema "${env.schema}" is not a version`, meta)
      if (s.major !== COMMAND_SCHEMA.major) {
        return fail('version_mismatch', `This client speaks commands v${s.major}; Principia speaks v${COMMAND_SCHEMA.major}.`, meta, s.major > COMMAND_SCHEMA.major ? 'Update Principia.' : 'Update the principia CLI (it ships with the app).')
      }
      if (s.minor !== COMMAND_SCHEMA.minor) meta.warning = `Client schema ${env.schema}, Principia ${COMMAND_SCHEMA_STRING}: some commands may differ.`
    }

    // 2. caller
    let who: Resolved
    try {
      who = await this.resolve(transport, env)
    } catch (e) {
      const err = HiveError.from(e)
      return fail(err.code, err.message, meta)
    }
    meta.caller = callerLabel(who.caller)
    // §8.2: work General starts is depth 0 like the founder's (its token depth 1), so General's own token depth (1) is
    // not one level more: the chats it routes get the same depth budget as ones the founder starts
    if (who.caller.kind === 'general') who = { ...who, depth: Math.max(0, who.depth - 1) }

    // 3. command + audience
    let spec = this.specOf(env.command)
    if (!spec) {
      const typed = Array.isArray(env.command) ? env.command : String(env.command)
      this.safeAudit({ caller: who.caller, spec: null, channel: null, command: commandName.slice(0, 200) || 'unknown', req: env.args, outcome: 'error', errorCode: 'unknown_command', t0 })
      return fail('unknown_command', `Unknown command: ${commandName}`, meta, `Did you mean: ${closestPaths(typed).join(', ')}`)
    }
    meta.command = pathKey(spec.path)

    // audience and the coarse scope matrix, before the args are read (§4)
    const why = refusal(spec, who.caller)
    if (why) {
      this.safeAudit({ caller: who.caller, spec, channel: channelOf(spec), req: env.args, outcome: 'error', errorCode: 'forbidden', t0 })
      return fail('forbidden', why, meta)
    }

    // a command over a union of ops runs as its op (memory vault setPath is a founder-only write, status a read)
    const opSpec = effectiveSpec(spec, env.args)
    if (opSpec !== spec) {
      spec = opSpec
      const whyOp = refusal(spec, who.caller)
      if (whyOp) {
        this.safeAudit({ caller: who.caller, spec, channel: channelOf(spec), req: env.args, outcome: 'error', errorCode: 'forbidden', t0 })
        return fail('forbidden', whyOp, meta)
      }
    }

    // 4. args
    const channel = channelOf(spec)
    let req: unknown
    try {
      // `--business Acme`: a business named by its name is its id from here on (an unknown name is not found)
      // a composite's `business` (business ask, hq_start_chat) is its business: resolved and checked like --business
      env = { ...env, args: this.businessByName(liftBusiness(spec, env.args), who.caller) }
      // the short form (`task create "title"`) becomes the full request
      if (spec.expand && env.args && typeof env.args === 'object' && !Array.isArray(env.args)) env = { ...env, args: spec.expand(env.args as Record<string, unknown>) }
      // `--business X` lands at the top; a request that takes its business one level down (tasks:create's task) gets it there
      if (channel) env = { ...env, args: nestCompany(env.args, this.d.takesCompany(channel)) }
      // a business caller's own business goes in before validation (some requests require one)
      const own = callerCompany(who.caller)
      const at = channel && own ? this.d.takesCompany(channel) : null
      let raw = at && own && env.args !== undefined ? fillCompany(env.args, at, own) : at && own && at.length === 0 ? { companyId: own } : env.args
      if (env.limit !== undefined && (typeof env.limit !== 'number' || !Number.isInteger(env.limit) || env.limit < 1)) throw new HiveError('bad_request', '--limit is a whole number, 1 or more')
      // flags the command does not take are refused, never dropped (zod would strip them); a lone value fills a list
      raw = this.checkFlags(spec, channel, raw)
      // `--project acme-web` (chat start): a project name is its id, among the projects the caller sees
      raw = await this.projectByName(raw, who.caller)
      req = channel ? this.d.parse(channel, raw === undefined ? undefined : raw) : (raw ?? {})
    } catch (e) {
      const err = HiveError.from(e)
      this.safeAudit({ caller: who.caller, spec, channel, req: env.args, outcome: 'error', errorCode: err.code, t0 })
      return fail(err.code, err.message, meta, `principia ${meta.command} --help`, err.errors)
    }

    // 5. scope (audience is part of it)
    let decision: ScopeDecision
    try {
      const s0 = spec
      decision = checkScope(s0, who.caller, req, this.d.scopeHost, (s) => {
        const ch = channelOf(s)
        return ch ? this.d.takesCompany(ch) : null
      })
      // §14: an agent writes in its own voice and never makes the founder's moves
      req = guardAgentArgs(s0, who.caller, decision.req, env.requestId)
      decision = { ...decision, req }
      // §12.3: the person this caller acts for reaches only their own businesses (the founder: every one)
      this.d.people?.check(who.caller.personId, decision.companyId)
    } catch (e) {
      const err = HiveError.from(e)
      // §6: a retry of a request that already finished replays its outcome even when the object is gone now (an
      // approved trash, merge or remove): the outcome was recorded for this same principal, request id and args
      const replay = this.replayFinished(spec, who, env.requestId, req)
      if (replay) {
        this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'replayed', t0, requestId: env.requestId ?? null })
        return replay
      }
      this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'error', errorCode: err.code, t0 })
      return fail(err.code, err.message, meta)
    }

    // 6. rate
    const rateKey = who.token?.id ?? who.rate ?? who.caller.kind
    // agent-context is read a noun at a time when `principia mcp` starts (~40 calls at once): it skips the per-second
    // burst, never the per-minute cap
    const introspect = spec.path[0] === 'agent-context'
    if ((who.token || who.rate) && ((!introspect && !this.burst.take(rateKey)) || !this.minute.take(rateKey))) {
      // one audit row per caller a second at most: a flood of refused calls never floods the audit
      const last = this.rateAudited.get(rateKey) ?? 0
      if (t0 - last >= 1000) {
        this.rateAudited.set(rateKey, t0)
        if (this.rateAudited.size > 1000) this.rateAudited.delete(this.rateAudited.keys().next().value as string)
        this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'error', errorCode: 'rate_limited', t0, companyId: decision.companyId })
      }
      return fail('rate_limited', 'Too many calls; slow down (30 a second, 600 a minute)', meta)
    }

    // 7. idempotency (writes)
    const principal = this.principalOf(who)
    let requestId: string | null = null
    if (spec.risk !== 'read') {
      requestId = env.requestId ?? newRequestId()
      if (!REQUEST_ID_RE.test(requestId)) {
        this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'error', errorCode: 'bad_request', t0, companyId: decision.companyId })
        return fail('bad_request', 'A request id is 8 to 64 letters, digits, - or _', meta)
      }
      meta.requestId = requestId
      const hash = argsHash(meta.command, req)
      try {
        const b = this.d.requests.begin(principal, requestId, meta.command, hash, who.caller.personId)
        if (b.kind === 'existing') {
          const row = b.row
          if (row.status === 'running') return { ok: true, status: 'in_progress', meta }
          this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'replayed', t0, requestId, companyId: decision.companyId })
          if (row.outcome) return { ...row.outcome, meta: { ...row.outcome.meta, replayed: true } } as CallResult
          return fail('internal', 'This request has no recorded outcome', meta)
        }
      } catch (e) {
        const err = HiveError.from(e)
        this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'error', errorCode: err.code, t0, requestId, companyId: decision.companyId })
        return fail(err.code, err.message, meta)
      }
    }
    // 7b. a composite's own check before anything runs or is asked (§12.5: `artifact share` with no linked cloud
    // fails now, not after the founder approved a card for it)
    const pre = channel ? (CHANNEL_PRECHECKS[pathKey(spec.path)] ? (r: Record<string, unknown>) => CHANNEL_PRECHECKS[pathKey(spec.path)]!(r, this.d.db) : undefined) : this.d.composites?.[`${compositeOf(spec)}:precheck`]
    if (pre) {
      try {
        await pre((req ?? {}) as Record<string, unknown>, { caller: who.caller, token: who.token, layer: this, spec, decision, env: { limit: env.limit, cursor: env.cursor, wait: env.wait } })
      } catch (e) {
        const err = HiveError.from(e)
        this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'error', errorCode: err.code, t0, requestId, companyId: decision.companyId })
        // nothing ran: the request id is free again
        this.release(principal, requestId)
        return fail(err.code, err.message, meta)
      }
    }

    const finish = (status: 'done' | 'failed' | 'waiting' | 'denied' | 'expired', r: CallResult, approvalId?: string | null): CallResult => {
      if (requestId) {
        try {
          this.d.requests.finish(principal, requestId, status, isWindow(who.caller) ? statusOnly(r) : r, approvalId)
        } catch (e) {
          this.d.log?.warn('commands: request record failed', { e: String(e) })
        }
      }
      return r
    }

    // 8. limits (agents starting agents)
    let approvalKind: ApprovalKind | null = spec.approval ?? (who.caller.kind !== 'founder' ? (spec.agentApproval ?? null) : null)
    let approvalSummary: string | null = null
    // a slot held from the check until the handler has stamped what it started (parallel calls cannot all pass)
    let slot: (() => void) | null = null
    // a command that starts agent work only on some requests (business file-task with start: true) counts then
    const startsAgent = spec.startsAgent === true || (!!spec.startsAgentIf && !!req && typeof req === 'object' && (req as Record<string, unknown>)[spec.startsAgentIf] === true)
    if (startsAgent && who.caller.kind !== 'founder') {
      try {
        // General names the business by a project (worktree create): the limits are that business's (§8.2)
        const co = decision.companyId ?? (await this.companyOfStart(req, who.caller))
        const v = this.d.limits.check(co, who.depth, co ? (this.d.companyName?.(co) ?? undefined) : undefined)
        if (v.kind === 'approval') {
          approvalKind = 'money'
          approvalSummary = v.summary
        } else if (!approvalKind && co) {
          slot = this.d.limits.reserve(co)
        }
      } catch (e) {
        const err = HiveError.from(e)
        this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'error', errorCode: err.code, t0, requestId, companyId: decision.companyId })
        // nothing ran: the request id is free again, so a retry under it runs once the limit allows
        this.release(principal, requestId)
        return fail(err.code, err.message, meta)
      }
    }

    // 9. approval
    // §12.4: a paired terminal's token is a file any process of the founder can read (an agent included), so what only
    // the founder may decide never runs on that token alone: approving is done on the Mac or the phone, and every other
    // founder-only write and every irreversible command is confirmed there (a card, like an agent's ask-first call)
    const terminal = isPairedTerminal(who)
    if (terminal && pathKey(spec.path) === 'approval approve') {
      this.d.log?.warn('commands: approval approve refused from a paired terminal', { tokenId: who.token?.id ?? null })
      this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'error', errorCode: 'forbidden', t0, requestId, companyId: decision.companyId })
      this.release(principal, requestId)
      return fail('forbidden', 'Approvals are approved on your Mac or your phone, not from a terminal (anything on this Mac can read its token).', meta, 'Open Needs you on the Mac or the phone')
    }
    // §3.3: every write from a paired terminal waits for the founder's tap (an agent can start a process that looks
    // exactly like the founder's terminal: screen, tmux, osascript); a tapped trust window lets plain writes through
    const trustedNow = terminal && !!who.token && this.trustedUntil(who.token.id) > this.now() && trustSkipsCard(spec)
    const confirmHere = terminal && needsPresence(spec) && !trustedNow
    if (confirmHere && (!approvalKind || env.yes)) {
      const kind: ApprovalKind = approvalKind ?? 'terminal'
      // the card shows what will run, exactly: a Slack draft's text is pinned into the request now
      req = await this.pinCardContent(spec, req)
      const shown = this.cardArgs(channel, req, kind)
      if (shown === null) {
        this.release(principal, requestId)
        return fail('bad_request', 'This request is too long to show in full on a confirm card (64 KB); nothing was done.', meta)
      }
      const a = this.d.approvals.create({
        requestId: requestId!,
        principal,
        caller: who.caller,
        companyId: decision.companyId,
        command: meta.command,
        // the request (a key's value too) stays in memory only: it is never written into the approvals table
        args: null,
        argsRedacted: shown,
        kind,
        summary: this.terminalSummary(spec, channel, req),
        timeoutMs: clampTimeout(env.approvalTimeoutS ?? TERMINAL_CONFIRM_S),
        depth: 0,
        ownerId: null,
        tokenId: who.token?.id ?? null
      })
      this.terminalArgs.set(a.id, req)
      this.d.log?.warn('commands: a paired terminal asked for a founder-only command; confirm on the Mac or phone', { command: meta.command, approvalId: a.id, tokenId: who.token?.id ?? null })
      const waiting: CallResult = { ok: true, status: 'waiting_for_you', approval: { id: a.id, kind: a.kind, summary: a.summary, expiresAt: a.expiresAt, askId: a.askId }, meta: { ...meta, hint: 'Confirm it on your Mac or your phone' } }
      finish('waiting', waiting, a.id)
      this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'waiting', t0, requestId, companyId: decision.companyId, approvalId: a.id })
      // the founder is at the terminal: wait for their tap (the CLI's --wait 0 returns at once)
      const waitS = Math.min(3300, Math.max(0, Number(env.wait ?? TERMINAL_CONFIRM_S)))
      if (!waitS) return waiting
      const decided = await this.d.approvals.waitFor(a.id, waitS * 1000)
      return decided ? this.outcomeOfApproval(decided, meta) : waiting
    }
    if (approvalKind) {
      if (who.caller.kind === 'founder') {
        if (who.caller.via === 'cli' && !env.yes) {
          // nothing ran: the same request id with --yes runs it (--retry-request <id> --yes)
          this.release(principal, requestId)
          return fail('confirm_required', `${meta.command} cannot be undone (${approvalKind.replace('_', ' ')}).`, meta, 'Run it again with --yes')
        }
      } else {
        req = await this.pinCardContent(spec, req)
        const shown = this.cardArgs(channel, req, approvalKind)
        if (shown === null) {
          this.release(principal, requestId)
          return fail('bad_request', 'This request is too long to show in full on an approval card (64 KB); nothing was done.', meta)
        }
        const a = this.d.approvals.create({
          requestId: requestId!,
          principal,
          caller: who.caller,
          companyId: decision.companyId,
          command: meta.command,
          args: req,
          // the card shows all of what will be posted, emailed or paid (§5), not a slice
          argsRedacted: shown,
          kind: approvalKind,
          summary: approvalSummary ?? this.summaryOf(who.caller, spec, req, decision.companyId),
          timeoutMs: clampTimeout(env.approvalTimeoutS),
          depth: who.depth,
          ownerId: who.ownerId,
          tokenId: who.token?.id ?? who.tokenId ?? null
        })
        const waiting: CallResult = { ok: true, status: 'waiting_for_you', approval: { id: a.id, kind: a.kind, summary: a.summary, expiresAt: a.expiresAt, askId: a.askId }, meta }
        finish('waiting', waiting, a.id)
        this.safeAudit({ caller: who.caller, spec, channel, req, outcome: 'waiting', t0, requestId, companyId: decision.companyId, approvalId: a.id })
        const waitS = Math.min(3300, Math.max(0, Number(env.wait ?? 0)))
        if (!waitS) return waiting
        const decided = await this.d.approvals.waitFor(a.id, waitS * 1000)
        return decided ? this.outcomeOfApproval(decided, meta) : waiting
      }
    }

    // 10-14. execute, bound, record
    try {
      const r = await this.execute({ spec, channel, req, who, decision, meta, requestId, env, t0 })
      return finish(r.ok ? 'done' : 'failed', r)
    } finally {
      slot?.()
    }
  }

  /** §5: the founder approved: run the stored call once, under the original caller and request id. */
  private async runApproved(a: ApprovalRow): Promise<CallResult> {
    const spec = byPath(a.command)
    const meta: CallMeta = { command: a.command, requestId: a.requestId, caller: callerLabel(a.caller), schema: COMMAND_SCHEMA_STRING }
    if (!spec) return fail('unknown_command', `Unknown command: ${a.command}`, meta)
    // a call whose request already finished never runs again (an approval reopened by a restore, §13.3): replay it
    const rec = (() => {
      try {
        return this.d.requests.get(a.principal, a.requestId)
      } catch {
        return null
      }
    })()
    if (rec && rec.status !== 'waiting' && rec.status !== 'running') {
      if (rec.outcome && (rec.status === 'done' || rec.status === 'failed')) return rec.outcome
      return fail('conflict', `This call already ended (${rec.status}); it does not run again.`, meta)
    }
    // a paired terminal's confirm card: its request was kept in memory only (never in the table); gone after a restart
    let args = a.args
    if (a.caller.kind === 'founder') {
      if (!this.terminalArgs.has(a.id)) return fail('conflict', 'This terminal request is no longer held (Principia restarted); run it again.', meta)
      args = this.terminalArgs.get(a.id)
      this.terminalArgs.delete(a.id)
    }
    if (a.kind === 'money' && a.companyId) this.d.limits.grantMore(a.companyId)
    const channel = channelOf(spec)
    // the asker's own depth, owner and token: approving never resets the depth limit (§8.2)
    const who: Resolved = { caller: a.caller, token: null, tokenId: a.tokenId, depth: a.depth ?? (a.caller.kind === 'founder' ? 0 : 1), ownerId: a.ownerId ?? ownerIdsOf(a.caller)[0] ?? null }
    const decision: ScopeDecision = { companyId: a.companyId, req: args, visible: a.companyId && a.caller.kind !== 'general' ? new Set([a.companyId]) : null }
    const r = await this.execute({ spec, channel, req: args, who, decision, meta, requestId: a.requestId, env: { v: 1, command: spec.path }, t0: this.now(), approvalId: a.id })
    try {
      this.d.requests.finish(a.principal, a.requestId, r.ok ? 'done' : 'failed', r, a.id)
    } catch {
      /* the approval keeps the outcome too */
    }
    return r
  }

  private async execute(x: {
    spec: CommandSpec
    channel: InvokeChannel | null
    req: unknown
    who: Resolved
    decision: ScopeDecision
    meta: CallMeta
    requestId: string | null
    env: CallEnvelope
    t0: number
    approvalId?: string | null
  }): Promise<CallResult> {
    const { spec, channel, who, decision, meta } = x
    const ctx: CallContext = { caller: who.caller, command: meta.command, requestId: x.requestId, depth: who.depth, tokenId: who.token?.id ?? who.tokenId ?? null, ownerId: who.ownerId, auditId: null }
    // an approved card or the founder's --yes is the confirm of an irreversible call: the handler asks no second time
    if (x.approvalId || (who.caller.kind === 'founder' && x.env.yes)) ctx.confirmed = true
    // a bad cursor or limit is refused before anything runs
    let runReq = x.req
    let native = false
    if (spec.list) {
      try {
        const limit = limitOf(spec, x.env.limit)
        const offset = decodeCursor(x.env.cursor, meta.command, x.req)
        // §8.1: a list that pages itself is asked for the rows this page needs (its own default otherwise)
        if (spec.list.native && channel && (x.env.limit !== undefined || offset > 0)) {
          const n = this.nativeLimit(channel, x.req, offset + limit)
          if (n !== null) {
            runReq = n.req
            native = true
          }
        }
      } catch (e) {
        const err = HiveError.from(e)
        return fail(err.code, err.message, meta)
      }
    }
    const before = await this.undoBefore(spec, x.req)
    const route = channel && who.caller.kind !== 'founder' ? this.d.agentRoutes?.[channel] : undefined
    let result: unknown
    try {
      result = await runInCall(ctx, async () => {
        if (route) return await route(runReq, { caller: who.caller, depth: who.depth, ownerId: who.ownerId, companyId: decision.companyId })
        if (channel) return await this.d.invoke(channel, runReq)
        const name = compositeOf(spec)!
        const fn = this.d.composites?.[name]
        if (!fn) throw new HiveError('not_implemented', `${meta.command} is not built yet`)
        const signal = signalOf(who)
        return await fn((x.req ?? {}) as Record<string, unknown>, { caller: who.caller, token: who.token, tokenId: who.token?.id ?? who.tokenId ?? null, approvalId: x.approvalId ?? null, layer: this, spec, decision, env: { limit: x.env.limit, cursor: x.env.cursor, wait: x.env.wait }, signal, ...(who.stream ? { stream: who.stream } : {}), ...(who.raw ? { raw: who.raw } : {}), ...(who.bound ? { bound: who.bound } : {}) })
      })
    } catch (e) {
      const err = HiveError.from(e)
      if (err.code === 'internal') this.d.log?.error?.(`[commands] ${meta.command}: ${err.message}`)
      this.safeAudit({ caller: who.caller, spec, channel, req: x.req, outcome: 'error', errorCode: err.code, t0: x.t0, requestId: x.requestId, companyId: decision.companyId, approvalId: x.approvalId })
      return fail(err.code, err.message, meta, undefined, err.errors)
    }
    // 11. bound the output: visible rows, one page, size caps
    result = filterVisible(result, decision.visible, this.d.scopeHost)
    // §14: keys are names only for every caller (the founder's terminal too): a value never leaves through a command
    if (spec.path[0] === 'keys') result = namesOnly(result)
    // an agent's list of chats or asks is its own (and what it started), not its siblings'
    result = filterMine(result, who.caller, spec.listMine, this.d.scopeHost)
    // app-wide answers say nothing about other businesses to a business caller
    const own = callerCompany(who.caller)
    if (own && spec.scope === 'any') result = onlyOwnBusiness(result, own)
    // §3.3: `status` says whether socket callers are checked against their process
    if (meta.command === 'status' && this.d.peerStatus && result && typeof result === 'object' && !Array.isArray(result)) {
      result = { ...(result as Record<string, unknown>), peerCheck: this.d.peerStatus() }
    }
    const p = page(spec, meta.command, x.req, result, { limit: x.env.limit, cursor: x.env.cursor, more: native })
    const b = bound(p.result, who.caller.kind === 'founder' ? FOUNDER_MAX_BYTES : AGENT_MAX_BYTES)
    // rows cut for size are not skipped: the next cursor starts at the first one left out
    const next = cursorAfterBound(p, b.kept, meta.command, x.req)
    meta.nextCursor = next.nextCursor
    meta.truncated = b.truncated
    if (next.hint) meta.hint = next.hint
    meta.auditId = this.safeAudit({
      caller: who.caller,
      spec,
      channel,
      req: x.req,
      outcome: 'ok',
      t0: x.t0,
      requestId: x.requestId,
      companyId: decision.companyId,
      approvalId: x.approvalId,
      undo: this.undoOf(spec, x.req, before)
    })
    return { ok: true, result: b.result === undefined ? null : b.result, meta }
  }

  private outcomeOfApproval(a: ApprovalRow, meta: CallMeta): CallResult {
    if (a.status === 'denied') return fail('approval_denied', 'The founder said no; nothing was done.', meta)
    if (a.status === 'expired') return fail('approval_expired', `Nobody answered in time; nothing was done.`, meta)
    if (a.outcome) return a.outcome
    return { ok: true, status: 'waiting_for_you', approval: { id: a.id, kind: a.kind, summary: a.summary, expiresAt: a.expiresAt, askId: a.askId }, meta }
  }

  /** An approval decided while nobody waited: the request row says what happened (request show). */
  recordApprovalOutcome(a: ApprovalRow): void {
    if (a.status !== 'denied' && a.status !== 'expired') return
    const meta: CallMeta = { command: a.command, requestId: a.requestId, caller: callerLabel(a.caller), schema: COMMAND_SCHEMA_STRING }
    const r = this.outcomeOfApproval(a, meta)
    try {
      this.d.requests.finish(a.principal, a.requestId, a.status, r, a.id)
      const spec = byPath(a.command)
      this.safeAudit({ caller: a.caller, spec, channel: spec ? channelOf(spec) : null, req: a.args, outcome: a.status, t0: this.now(), requestId: a.requestId, companyId: a.companyId, approvalId: a.id })
    } catch (e) {
      this.d.log?.warn('commands: approval outcome record failed', { e: String(e) })
    }
  }

  // ---------- §3.3 terminal trust ----------

  /** Until when (ms) a paired terminal's plain writes run without a card; 0 = not trusted. */
  trustedUntil(tokenId: string): number {
    const until = this.trusted.get(tokenId) ?? 0
    if (until && until <= this.now()) this.trusted.delete(tokenId)
    return until > this.now() ? until : 0
  }
  /** The founder tapped "trust this terminal for N minutes" (only ever from an approved card: cliDevices.trust). */
  trustTerminal(tokenId: string, minutes: number): number {
    const m = Math.min(TERMINAL_TRUST_MAX_MIN, Math.max(1, Math.round(minutes)))
    const until = this.now() + m * 60_000
    this.trusted.set(tokenId, until)
    return until
  }
  untrustTerminal(tokenId: string): boolean {
    return this.trusted.delete(tokenId)
  }

  /** A paired terminal's card title: the exact `principia …` line it asks to run (values of keys never shown). */
  private terminalSummary(spec: CommandSpec, channel: InvokeChannel | null, req: unknown): string {
    if (pathKey(spec.path) === TERMINAL_TRUST_COMMAND) {
      const m = Number((req as { minutes?: unknown } | null)?.minutes)
      return `Your terminal asks to be trusted for ${Number.isFinite(m) ? Math.min(TERMINAL_TRUST_MAX_MIN, Math.max(1, Math.round(m))) : '?'} minutes: its writes would run without asking you until then`
    }
    let line: string
    try {
      const shown = auditArgs(channel, req)
      line = shown && typeof shown === 'object' && !Array.isArray(shown) && !('values' in (shown as object) && (shown as { values?: unknown }).values === 'not recorded') ? formatCommand(spec, shown as Record<string, unknown>) : `principia ${pathKey(spec.path)}`
    } catch {
      line = `principia ${pathKey(spec.path)}`
    }
    return `Your terminal wants to run: ${(this.d.redact ?? ((x: string) => x))(line)}`
  }

  /**
   * §5: what a card asks the founder to approve is exactly what runs. `slack draft decide --decision send` with no
   * --text posts the draft as it is now: its text is read and pinned into the request, so the card shows it and a
   * later edit of the draft cannot change what was approved.
   */
  private async pinCardContent(spec: CommandSpec, req: unknown): Promise<unknown> {
    if (pathKey(spec.path) !== 'slack draft decide' || !req || typeof req !== 'object') return req
    const r = req as { id?: unknown; decision?: unknown; text?: unknown }
    if (r.decision !== 'send' || (typeof r.text === 'string' && r.text) || typeof r.id !== 'string') return req
    try {
      const d = (await this.d.invoke('slack:draftGet', { id: r.id })) as { draft?: { text?: unknown } } | null
      const text = d?.draft?.text
      return typeof text === 'string' && text ? { ...r, text } : req
    } catch {
      return req
    }
  }

  // ---------- helpers ----------

  private release(principal: string, requestId: string | null): void {
    if (!requestId) return
    try {
      this.d.requests.release(principal, requestId)
    } catch (e) {
      this.d.log?.warn('commands: request release failed', { e: String(e) })
    }
  }

  /**
   * A native list's request with `limit: want`, or the largest limit its schema takes (validated by the channel's own
   * schema); null when the request takes no limit.
   */
  private nativeLimit(channel: InvokeChannel, req: unknown, want: number): { req: unknown } | null {
    if (req !== undefined && (req === null || typeof req !== 'object' || Array.isArray(req))) return null
    const base = (req ?? {}) as Record<string, unknown>
    for (const n of [want, 1000, 500, 200, 100, 50]) {
      if (n > want) continue
      try {
        return { req: this.d.parse(channel, { ...base, limit: n }) }
      } catch {
        /* over the schema's max: try a smaller one */
      }
    }
    return null
  }

  /**
   * §11: the top-level args a command takes, from its channel's request (fieldsOf) or a composite's flags. An unknown
   * key is bad_request naming it (an agent must know its filter was not applied); a string where the request takes a
   * list is a list of one (`--paths /one/folder`). `companyId` (--business) is always accepted.
   */
  private checkFlags(spec: CommandSpec, channel: InvokeChannel | null, raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const a = raw as Record<string, unknown>
    let known: Map<string, FieldKind> | null = null
    if (channel) known = this.d.fieldsOf?.(channel) ?? null
    else if (spec.flags) known = new Map(spec.flags.map((f) => [f.name, f.type === 'boolean' ? 'boolean' : f.type === 'number' ? 'number' : 'other'] as const))
    if (!known) return raw
    const allowed = new Set([...known.keys(), ...(channel ? [] : (spec.positional ?? [])), 'companyId'])
    const unknown = Object.keys(a).filter((k) => !allowed.has(k))
    if (unknown.length) {
      const flag = (k: string): string => `--${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`
      throw new HiveError('bad_request', `${pathKey(spec.path)} does not take ${unknown.map(flag).join(', ')}. It takes: ${[...known.keys()].map(flag).join(', ') || 'no flags'}`)
    }
    let out: Record<string, unknown> | null = null
    for (const [k, kind] of known) {
      const v = a[k]
      if (kind === 'array' && v !== undefined && v !== null && !Array.isArray(v)) (out ??= { ...a })[k] = [v]
      else if (kind === 'number' && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) (out ??= { ...a })[k] = Number(v)
      else if (kind === 'boolean' && (v === 'true' || v === 'false')) (out ??= { ...a })[k] = v === 'true'
    }
    return out ?? raw
  }

  /** The projects a caller sees (a business caller: its own business's; General and the founder: all). */
  private async visibleRepos(caller: Caller): Promise<Repo[]> {
    let all: Repo[]
    try {
      all = (await this.d.invoke('repos:list', {})) as Repo[]
    } catch {
      return []
    }
    if (!Array.isArray(all)) return []
    const own = callerCompany(caller)
    return own ? all.filter((r) => (r.companyId ?? PERSONAL_COMPANY_ID) === own) : all
  }

  /** A project by name (exact, else one partial match) among the visible ones; not_found / bad_request otherwise. */
  private async findRepo(q: string, caller: Caller): Promise<Repo> {
    const repos = await this.visibleRepos(caller)
    const byId = repos.find((r) => r.id === q)
    if (byId) return byId
    const lower = q.toLowerCase()
    const exact = repos.filter((r) => r.name.toLowerCase() === lower)
    const hits = exact.length ? exact : repos.filter((r) => r.name.toLowerCase().includes(lower))
    if (hits.length === 1) return hits[0]!
    throw new HiveError(hits.length ? 'bad_request' : 'not_found', hits.length ? `"${q}" matches ${hits.map((r) => r.name).join(', ')}: name one` : `No project called "${q}"`)
  }

  /** A channel request's repoId that is a name (`--project acme-web`) becomes the project's id. */
  private async projectByName(raw: unknown, caller: Caller): Promise<unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const a = raw as Record<string, unknown>
    const v = a.repoId
    if (typeof v !== 'string' || !v.trim() || /^repo_[A-Za-z0-9_-]+$/.test(v)) return raw
    const repo = await this.findRepo(v.trim(), caller)
    return { ...a, repoId: repo.id }
  }

  /** The business a start lands in when the request names it only by a project or a repo (General's calls). */
  private async companyOfStart(req: unknown, caller: Caller): Promise<string | null> {
    if (!req || typeof req !== 'object' || Array.isArray(req)) return null
    const a = req as Record<string, unknown>
    if (typeof a.companyId === 'string') return a.companyId
    if (typeof a.repoId === 'string') return this.d.scopeHost.companyOf('repo', a.repoId) ?? null
    if (typeof a.project === 'string') {
      try {
        const r = await this.findRepo(a.project, caller)
        return r.companyId ?? PERSONAL_COMPANY_ID
      } catch {
        return null
      }
    }
    return null
  }

  private businessByName(args: unknown, caller: Caller): unknown {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return args
    const a = args as Record<string, unknown>
    const v = a.companyId
    const own = callerCompany(caller)
    if (typeof v !== 'string' || !v) return args
    if (/^co_[A-Za-z0-9_-]+$/.test(v) || !this.d.companyIdOf) {
      // a business caller naming any business but its own reads as not found, on every command (scope `any` too)
      if (own && v !== own) throw new HiveError('not_found', 'Not found')
      return args
    }
    let id: string | null
    try {
      // an id, the name, or one business whose name holds these words (General's "Acm"); several: name one
      id = this.d.companyIdOf(v)
    } catch (e) {
      // a business caller learns nothing about other businesses' names: an ambiguous name is like none
      if (own) throw new HiveError('not_found', 'Not found')
      throw e
    }
    // a business caller learns nothing about other businesses' names or ids (§4): another business is like none
    if (!id || (own && id !== own)) throw new HiveError('not_found', own ? 'Not found' : `No business called "${v}"`)
    return { ...a, companyId: id }
  }

  private specOf(command: CallEnvelope['command']): CommandSpec | null {
    if (Array.isArray(command)) return byPath(command)
    const s = String(command ?? '')
    if (s.includes(':')) return isUiOnly(s) ? null : byChannel(s)
    return byPath(s)
  }

  private async resolve(t: Transport, env: CallEnvelope): Promise<Resolved> {
    if (t.kind === 'caller') return { caller: t.caller, token: null, depth: t.depth ?? (t.caller.kind === 'founder' ? 0 : 1), ownerId: t.ownerId ?? ownerIdsOf(t.caller)[0] ?? null, ...(t.stream ? { stream: t.stream } : {}), ...(t.signal ? { signal: t.signal } : {}), ...(t.raw ? { raw: t.raw } : {}), ...(t.bound ? { bound: t.bound } : {}), ...(t.rate ? { rate: t.rate } : {}) }
    if (t.kind === 'founder-cli') return { caller: { kind: 'founder', via: 'cli', personId: 'founder' }, token: null, depth: 0, ownerId: null }
    const tok = t.token ?? env.token ?? null
    if (!tok) throw new HiveError('token_expired', 'No Principia token. Run this inside a Principia session (PRINCIPIA_TOKEN), or pair this terminal.')
    const info = this.d.tokens.verify(tok)
    if (this.d.peerCheck) await this.d.peerCheck(info, t.peerPid)
    return { caller: info.caller, token: info, depth: info.depth, ownerId: info.ownerId, ...(t.stream ? { stream: t.stream } : {}) }
  }

  private principalOf(who: Resolved): string {
    if (who.caller.kind === 'founder') return 'founder'
    return who.ownerId ?? who.token?.id ?? callerLabel(who.caller)
  }

  private summaryOf(caller: Caller, spec: CommandSpec, req: unknown, companyId: string | null): string {
    const biz = companyId ? (this.d.companyName?.(companyId) ?? companyId) : null
    const who = caller.kind === 'general' ? 'General' : caller.kind === 'slack' ? `A Slack run${biz ? ` in ${biz}` : ''}` : caller.kind === 'task' ? `A task agent${biz ? ` in ${biz}` : ''}` : `An agent${biz ? ` in ${biz}` : ''}`
    const ids = req && typeof req === 'object' ? Object.values(req as Record<string, unknown>).filter((v) => typeof v === 'string' && v.length < 80).slice(0, 2) : []
    return `${who} wants to ${spec.summary.charAt(0).toLowerCase()}${spec.summary.slice(1)}${ids.length ? ` (${ids.join(', ')})` : ''}`
  }

  /**
   * A card's args: full-detail kinds (money, posts, emails, a terminal's confirm) whole, or null when too long to show
   * whole (the founder never approves a part as if it were all); others a preview.
   */
  private cardArgs(channel: InvokeChannel | null, req: unknown, kind: ApprovalKind): string | null {
    if (!FULL_DETAIL_KINDS.has(kind)) return this.redactJson(auditArgs(channel, req), 4000)
    const whole = this.redactJson(auditArgs(channel, req), Infinity)
    return whole.length > FULL_ARGS_MAX ? null : whole
  }

  private redactJson(v: unknown, max = 4000): string {
    let s: string
    try {
      s = JSON.stringify(v ?? null)
    } catch {
      s = '[unserializable]'
    }
    return (this.d.redact ?? ((x: string) => x))(s).slice(0, max)
  }

  private async undoBefore(spec: CommandSpec | null, req: unknown): Promise<unknown> {
    const rule = spec ? UNDO[pathKey(spec.path)] : undefined
    if (!rule?.before || !req || typeof req !== 'object') return undefined
    try {
      return await rule.before(req as Record<string, unknown>, (ch, r) => this.d.invoke(ch as InvokeChannel, r), this.d.db)
    } catch {
      return undefined
    }
  }
  private undoOf(spec: CommandSpec | null, req: unknown, before: unknown): UndoSpec | null {
    const rule = spec ? UNDO[pathKey(spec.path)] : undefined
    if (!rule) return null
    try {
      return rule.inverse((req ?? {}) as Record<string, unknown>, before)
    } catch {
      return null
    }
  }

  private safeAudit(e: {
    caller: Caller
    spec: CommandSpec | null
    channel: string | null
    /** the command as typed, when it names no spec */
    command?: string
    req: unknown
    outcome: AuditOutcome
    t0: number
    errorCode?: string | null
    requestId?: string | null
    companyId?: string | null
    approvalId?: string | null
    undo?: UndoSpec | null
  }): string | null {
    // the window's reads are not recorded (it refetches on every data:changed), whichever door it used (§13.6)
    if (e.caller.kind === 'founder' && e.caller.via === 'ui' && e.spec?.risk === 'read' && e.outcome === 'ok') return null
    try {
      return this.d.audit.record({
        caller: e.caller,
        companyId: e.companyId !== undefined ? e.companyId : this.companyGuess(e.req),
        command: e.spec ? pathKey(e.spec.path) : (e.command ?? e.channel ?? 'unknown'),
        channel: e.channel,
        args: e.req,
        requestId: e.requestId ?? null,
        outcome: e.outcome,
        errorCode: e.errorCode ?? null,
        durationMs: this.now() - e.t0,
        approvalId: e.approvalId ?? null,
        undo: e.undo ?? null
      })
    } catch (err) {
      this.d.log?.warn('commands: audit failed', { e: String(err) })
      return null
    }
  }
  private companyGuess(req: unknown): string | null {
    try {
      return checkScope({ path: ['x'], summary: '', target: { composite: 'x' }, audience: 'agent', scope: 'any', risk: 'read' }, FOUNDER_UI, req, this.d.scopeHost, () => null).companyId
    } catch {
      return null
    }
  }
}

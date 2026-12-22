/**
 * The dispatch path of POST /v1/cmd (docs/V2.md §7.1), in order: envelope, caller, lookup, args, scope (+ object
 * rules), rate limit, idempotency, queue and limits, approval, handler, result check, audit, answer.
 */
import {
  type AnyCommand,
  type Approval,
  canonicalJson,
  CmdRequest,
  type CmdResponse,
  type CommandName,
  ERROR_CODES,
  type ErrorShape,
  getCommand,
  isCompatible,
  MAX_RESPONSE_BYTES,
  newId,
  PROTOCOL_VERSION,
  PrincipiaError,
  scopeAllows,
} from '@principia/protocol'
import type { Agents } from './agents.ts'
import type { Approvals } from './approvals.ts'
import { actorOf, type Caller, callerKey, type CallerRef, labelOf, RateLimiter, refOf, scopeOf } from './auth.ts'
import type { Core } from './core.ts'
import type { Queue } from './queue.ts'
import { iso, json, sha256Hex } from './util.ts'

export interface Ctx {
  caller: Caller
  requestId: string
}

export type HandlerFn = (args: unknown, ctx: Ctx) => Promise<unknown>
export type HandlerTable = Record<CommandName, HandlerFn>

type Body = { status: 'ok'; result: unknown } | { status: 'pending_approval'; approval: Approval } | { status: 'error'; error: ErrorShape }
export interface Answer {
  http: number
  body: CmdResponse
}

interface HeldCall {
  caller: CallerRef
  cmd: string
  args: unknown
  key: string
}

/** commands refused while the queue is paused */
const QUEUED_CMDS = new Set(['agent.launch', 'routine.run'])
/** commands an agent over its daily budget may not call */
const SPENDING_CMDS = new Set(['agent.launch', 'agent.send'])

export class Dispatcher {
  private readonly core: Core
  private readonly handlers: HandlerTable
  private readonly approvals: Approvals
  private readonly agents: Agents
  private readonly queue: Queue
  private readonly resolveRef: (r: CallerRef) => Caller
  private readonly limiter: RateLimiter
  /** approved held calls being run: approvalId -> the answer body */
  private executions = new Map<string, Promise<Body>>()
  private okListeners = new Set<(cmd: string) => void>()

  constructor(
    core: Core,
    deps: { handlers: HandlerTable; approvals: Approvals; agents: Agents; queue: Queue; resolveRef: (r: CallerRef) => Caller },
  ) {
    this.core = core
    this.handlers = deps.handlers
    this.approvals = deps.approvals
    this.agents = deps.agents
    this.queue = deps.queue
    this.resolveRef = deps.resolveRef
    this.limiter = new RateLimiter(() => core.clock.now())
    this.approvals.onDecided((a, call) => this.onDecided(a, call as HeldCall | null))
  }

  /** after a command succeeded (open streams re-check their callers after device / share / contact changes) */
  onOk(fn: (cmd: string) => void): void {
    this.okListeners.add(fn)
  }

  private notifyOk(cmd: string): void {
    for (const fn of this.okListeners) {
      try {
        fn(cmd)
      } catch (e) {
        this.core.log.error('command listener failed', { cmd, error: e })
      }
    }
  }

  async handle(raw: unknown, caller: Caller, protocolHeader?: string | null): Promise<Answer> {
    const t0 = this.core.clock.now()
    const requestId = newId('request', t0)
    let cmdName = typeof raw === 'object' && raw !== null && typeof (raw as { cmd?: unknown }).cmd === 'string' ? String((raw as { cmd: string }).cmd).slice(0, 64) : ''
    const answer = (body: Body, replayed = false): Answer => {
      const meta = { cmd: cmdName, requestId, protocol: PROTOCOL_VERSION, replayed, durationMs: Math.max(0, this.core.clock.now() - t0) }
      const http = body.status === 'error' ? ERROR_CODES[body.error.code].http : 200
      return { http, body: { ...body, meta } as CmdResponse }
    }
    const err = (e: unknown): Body => ({ status: 'error', error: this.safeError(e) })

    // 1. envelope
    if (protocolHeader && !isCompatible(protocolHeader)) {
      return answer(err(new PrincipiaError('version_mismatch', `this server speaks protocol ${PROTOCOL_VERSION}; the client sent ${protocolHeader}`)))
    }
    const env = CmdRequest.safeParse(raw)
    if (!env.success) return answer(err(new PrincipiaError('bad_request', 'not a valid command envelope', { details: env.error.issues })))
    const req = env.data
    cmdName = req.cmd

    // 3. lookup
    const spec = getCommand(req.cmd)
    if (!spec) return answer(err(new PrincipiaError('unknown_command', `no command ${req.cmd}`)))

    const audit = (outcome: 'ok' | 'error' | 'refused' | 'pending_approval' | 'replayed', args: unknown, errorCode: string | null, approvalId: string | null = null) =>
      this.audit(caller, spec.name, args, outcome, errorCode, req.idempotencyKey ?? null, approvalId)

    // 4. args
    const parsed = spec.args.safeParse(req.args)
    if (!parsed.success) {
      const e = new PrincipiaError('invalid_args', `invalid args for ${spec.name}`, { details: parsed.error.issues })
      audit('refused', null, e.code)
      return answer(err(e))
    }
    const args = parsed.data as unknown

    try {
      // 5. scope + object rules
      if (!scopeAllows(scopeOf(caller), spec.scope)) throw new PrincipiaError('forbidden', `${spec.name} needs ${spec.scope} scope`)
      this.checkObject(spec, args, caller)
      // 6. rate limit
      if (!this.limiter.take(caller)) throw new PrincipiaError('rate_limited', 'too many calls; slow down')
    } catch (e) {
      audit('refused', args, this.safeError(e).code)
      return answer(err(e))
    }

    // 7. idempotency
    const key = req.idempotencyKey ?? null
    const ckey = callerKey(caller)
    if (spec.mutates) {
      if (!key) {
        audit('refused', args, 'bad_request')
        return answer(err(new PrincipiaError('bad_request', `${spec.name} changes state and needs an idempotencyKey`)))
      }
      const hash = sha256Hex(canonicalJson({ cmd: spec.name, args }))
      const prior = this.core.db.get<{ cmd: string; args_hash: string; status: string; approval_id: string | null; response: string | null }>(
        'SELECT * FROM idempotency WHERE caller = :c AND key = :k',
        { c: ckey, k: key },
      )
      if (prior) {
        if (prior.cmd !== spec.name || prior.args_hash !== hash) {
          audit('refused', args, 'idempotency_conflict')
          return answer(err(new PrincipiaError('idempotency_conflict', 'this idempotency key was used with different args')))
        }
        if (prior.status === 'running') return answer(err(new PrincipiaError('in_progress', 'a call with this key is still running')))
        if (prior.status === 'done') {
          audit('replayed', args, null, prior.approval_id)
          return answer(JSON.parse(prior.response!) as Body, true)
        }
        // pending approval
        audit('replayed', args, null, prior.approval_id)
        return answer(await this.awaitApproval(prior.approval_id!, req.wait), true)
      }
      try {
        this.core.db.run(`INSERT INTO idempotency(caller, key, cmd, args_hash, status, created_at) VALUES (:c, :k, :cmd, :h, 'running', :now)`, {
          c: ckey,
          k: key,
          cmd: spec.name,
          h: hash,
          now: iso(t0),
        })
      } catch {
        return answer(err(new PrincipiaError('in_progress', 'a call with this key is still running')))
      }
    }

    try {
      // 8. queue and limits
      if (QUEUED_CMDS.has(spec.name) && this.queue.isPaused()) throw new PrincipiaError('paused', 'the run queue is paused; nothing new starts', { hint: 'queue.status shows why' })
      if (caller.kind === 'agent' && SPENDING_CMDS.has(spec.name)) {
        const me = this.agents.get(caller.agent.id)
        const budget = me.limits.dailyBudgetUsd ?? this.core.config.defaultDailyBudgetUsd
        if (budget !== null && me.costUsdToday >= budget) throw new PrincipiaError('limit_exceeded', `agent ${me.name} is over its daily budget ($${budget})`)
      }

      // 9. approval
      const needsApproval = spec.approval === 'presence' || (spec.approval === 'agent' && caller.kind === 'agent')
      if (needsApproval) {
        const redacted = this.core.redactor.args(spec.name, args)
        // the owner approves what it reads: a message whose text holds a project secret is refused, never sent with
        // the secret while the approval showed [redacted]
        if (spec.name === 'peer.send' && canonicalJson(redacted) !== canonicalJson(args)) {
          throw new PrincipiaError('forbidden', 'the message contains a project secret (an env value); it is not sent', { hint: 'send it without the secret' })
        }
        const call: HeldCall = { caller: refOf(caller), cmd: spec.name, args, key: key! }
        const a = this.approvals.create({
          kind: spec.approval === 'presence' ? 'risky_action' : 'command',
          risky: spec.approval === 'presence',
          agentId: caller.kind === 'agent' ? caller.agent.id : null,
          cmd: spec.name,
          args: redacted,
          title: `${labelOf(caller)} wants to run ${spec.name}`,
          detail: approvalDetail(spec.name, redacted),
          idempotencyKey: key,
          ttlMs: this.core.config.approvalTtlS * 1000,
          call,
        })
        this.core.db.run(`UPDATE idempotency SET status = 'pending', approval_id = :a WHERE caller = :c AND key = :k`, { a: a.id, c: ckey, k: key })
        audit('pending_approval', args, null, a.id)
        return answer(await this.awaitApproval(a.id, req.wait))
      }

      // 10-11. handler + result
      const body = await this.execute(spec, args, caller, requestId)
      // 12. audit
      audit(body.status === 'ok' ? 'ok' : 'error', args, body.status === 'error' ? body.error.code : null)
      if (spec.mutates) this.store(ckey, key!, body)
      if (body.status === 'ok') this.notifyOk(spec.name)
      return answer(body)
    } catch (e) {
      const body = err(e)
      audit('refused', args, (body as { error: ErrorShape }).error.code)
      if (spec.mutates) this.store(ckey, key!, body)
      return answer(body)
    }
  }

  /** an answer for a call refused before dispatch (bad token, body too large) */
  reject(raw: unknown, e: unknown): Answer {
    const cmd = typeof raw === 'object' && raw !== null && typeof (raw as { cmd?: unknown }).cmd === 'string' ? String((raw as { cmd: string }).cmd).slice(0, 64) : ''
    const error = this.safeError(e)
    return {
      http: ERROR_CODES[error.code].http,
      body: { status: 'error', error, meta: { cmd, requestId: newId('request', this.core.clock.now()), protocol: PROTOCOL_VERSION, replayed: false, durationMs: 0 } },
    }
  }

  /** runs the handler and validates its result against the command's schema */
  private async execute(spec: AnyCommand, args: unknown, caller: Caller, requestId: string): Promise<Body> {
    try {
      const out = await this.handlers[spec.name](args, { caller, requestId })
      const checked = spec.result.safeParse(out)
      if (!checked.success) {
        this.core.log.error('handler result failed its schema', { cmd: spec.name, issues: checked.error.issues })
        return { status: 'error', error: { code: 'internal', message: `${spec.name} produced an invalid result` } }
      }
      if (Buffer.byteLength(JSON.stringify(checked.data)) > MAX_RESPONSE_BYTES) {
        return { status: 'error', error: { code: 'too_large', message: 'the answer is over the size cap', hint: 'ask for a smaller page (limit)' } }
      }
      return { status: 'ok', result: checked.data }
    } catch (e) {
      const pe = this.safeError(e)
      if (pe.code === 'internal') this.core.log.error('handler failed', { cmd: spec.name, error: e })
      return { status: 'error', error: pe }
    }
  }

  /** stores the answer for replays; retryable failures are forgotten so a retry runs again */
  private store(ckey: string, key: string, body: Body): void {
    if (body.status === 'error' && ERROR_CODES[body.error.code].retry) {
      this.core.db.run('DELETE FROM idempotency WHERE caller = :c AND key = :k', { c: ckey, k: key })
      return
    }
    this.core.db.run(`UPDATE idempotency SET status = 'done', response = :r WHERE caller = :c AND key = :k`, { c: ckey, k: key, r: json(body) })
  }

  private async awaitApproval(approvalId: string, waitS: number): Promise<Body> {
    const a = await this.approvals.wait(approvalId, waitS * 1000)
    if (a.status === 'pending') return { status: 'pending_approval', approval: a }
    const running = this.executions.get(approvalId)
    if (running) return running
    const row = this.core.db.get<{ response: string | null }>('SELECT response FROM idempotency WHERE approval_id = :a', { a: approvalId })
    if (row?.response) return JSON.parse(row.response) as Body
    // approved (or canceled) but never run: never report that as the owner's denial
    if (a.status === 'approved') return { status: 'error', error: NEVER_RAN }
    return { status: 'error', error: denial(a) }
  }

  /** an approval of a held call was decided: run it (approved) or store the refusal */
  private onDecided(a: Approval, call: HeldCall | null): void {
    if (!call || (a.kind !== 'command' && a.kind !== 'risky_action')) return
    const spec = getCommand(call.cmd)
    if (!spec) return
    const exec = (async (): Promise<Body> => {
      let caller: Caller
      try {
        caller = this.resolveRef(call.caller)
      } catch (e) {
        // the caller is gone (an ended agent): keep the answer so a retry with the same key gets it
        const body: Body = { status: 'error', error: this.safeError(e) }
        this.core.db.run(`UPDATE idempotency SET status = 'done', response = :r WHERE approval_id = :a AND response IS NULL`, { a: a.id, r: json(body) })
        return body
      }
      const ckey = callerKey(caller)
      if (a.status !== 'approved') {
        const body: Body = { status: 'error', error: denial(a) }
        this.store(ckey, call.key, body)
        this.audit(caller, spec.name, call.args, 'refused', body.error.code, call.key, a.id)
        return body
      }
      const body = await this.execute(spec, call.args, caller, newId('request', this.core.clock.now()))
      this.audit(caller, spec.name, call.args, body.status === 'ok' ? 'ok' : 'error', body.status === 'error' ? body.error.code : null, call.key, a.id)
      // keep the answer even when retryable: the approval was spent on this call
      this.core.db.run(`UPDATE idempotency SET status = 'done', response = :r WHERE caller = :c AND key = :k`, { c: ckey, k: call.key, r: json(body) })
      if (body.status === 'ok') this.notifyOk(spec.name)
      return body
    })()
    this.executions.set(a.id, exec)
    void exec.finally(() => setTimeout(() => this.executions.delete(a.id), 60_000).unref())
  }

  /** object-level rules: agents only inside their own project (sandboxed: only on themselves), guests only on their agent */
  private checkObject(spec: AnyCommand, args: unknown, caller: Caller): void {
    const a = (args ?? {}) as Record<string, unknown>
    const str = (k: string): string | null => (typeof a[k] === 'string' ? (a[k] as string) : null)
    if (caller.kind === 'guest') {
      // share.self takes no target: it answers about the caller's own share
      if (spec.name === 'share.self') return
      const target = str('agentId')
      if (target !== caller.share.agentId) throw new PrincipiaError('forbidden', 'a share gives access to its own agent only')
      if (spec.name === 'agent.send' && caller.share.mode !== 'work') throw new PrincipiaError('forbidden', 'a Watch share is read-only')
      return
    }
    if (caller.kind !== 'agent') return
    const me = caller.agent
    if (me.sandboxed) {
      const target = str('agentId')
      const self = target === me.id || (spec.name === 'agent.report' && target === null)
      if (!self) throw new PrincipiaError('forbidden', 'a sandboxed agent may act only on itself')
      return
    }
    const projectOf = (table: 'agents' | 'worktrees' | 'routines', id: string): string | null =>
      this.core.db.get<{ project_id: string }>(`SELECT project_id FROM ${table} WHERE id = :id`, { id })?.project_id ?? null
    const outside = (p: string | null) => p !== null && p !== me.projectId
    if (outside(str('projectId'))) throw new PrincipiaError('forbidden', 'an agent acts only inside its own project')
    for (const [k, table] of [
      ['agentId', 'agents'],
      ['parentId', 'agents'],
      ['worktreeId', 'worktrees'],
      ['routineId', 'routines'],
    ] as const) {
      const id = str(k)
      if (id && outside(projectOf(table, id))) throw new PrincipiaError('forbidden', 'an agent acts only inside its own project')
    }
    const wt = str('worktree')
    if (wt && wt !== 'new' && wt !== 'main' && outside(projectOf('worktrees', wt))) throw new PrincipiaError('forbidden', 'an agent acts only inside its own project')
    if (spec.name === 'agent.report' && str('agentId') && str('agentId') !== me.id) throw new PrincipiaError('forbidden', 'an agent reports only its own outcome')
  }

  private audit(caller: Caller, cmd: string, args: unknown, outcome: string, errorCode: string | null, key: string | null, approvalId: string | null): void {
    const actor = actorOf(caller)
    try {
      this.core.db.run(
        `INSERT INTO audit(id, at, actor, actor_kind, cmd, args, outcome, error_code, idempotency_key, approval_id)
         VALUES (:id, :at, :actor, :kind, :cmd, :args, :outcome, :code, :key, :approvalId)`,
        {
          id: newId('audit', this.core.clock.now()),
          at: iso(this.core.clock.now()),
          actor: json(actor),
          kind: actor.kind,
          cmd,
          args: args === null || args === undefined ? null : json(this.core.redactor.args(cmd, args)),
          outcome,
          code: errorCode,
          key,
          approvalId,
        },
      )
    } catch (e) {
      this.core.log.error('audit write failed', { cmd, error: e })
    }
  }

  /** errors leave the server redacted */
  private safeError(e: unknown): ErrorShape {
    const pe = PrincipiaError.from(e).toJSON()
    return { ...pe, message: this.core.redactor.string(pe.message), ...(pe.hint ? { hint: this.core.redactor.string(pe.hint) } : {}) }
  }
}

const NEVER_RAN: ErrorShape = { code: 'conflict', message: 'approved, but it never ran (the server restarted or the caller is gone); nothing was done', hint: 'call again with a new idempotency key' }

function denial(a: Approval): ErrorShape {
  if (a.status === 'canceled') return { code: 'approval_denied', message: a.note ? `canceled: ${a.note}` : 'the approval was canceled' }
  if (a.status === 'expired') return { code: 'approval_expired', message: 'nobody decided in time' }
  return { code: 'approval_denied', message: a.note ? `denied: ${a.note}` : 'the owner denied this' }
}

/** what the owner reads before deciding; a peer request's text is shown whole */
function approvalDetail(cmd: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>
  if (cmd === 'peer.send' && typeof a.text === 'string') return `To ${String(a.toAgent)} (contact ${String(a.contactId)}):\n\n${a.text}`
  return JSON.stringify(args, null, 2)
}

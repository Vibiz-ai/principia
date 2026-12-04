/**
 * CLI-FIRST.md §1 rule 3: commands that are not one channel. Foundation set: approvals, activity (audit + undo),
 * request show, spend limits and agent-context. Visibility follows §4: the founder sees everything, General the
 * headlines, everyone else their own.
 */
import { createHash } from 'node:crypto'
import { HiveError } from '../../shared/errors'
import { refusal } from '../../shared/commands/access'
import { COMMANDS, commandsFingerprint, pathKey } from '../../shared/commands/registry'
import type { Caller, CallResult } from '../../shared/commands/types'
import { callerCompany, callerLabel, FOUNDER_CLI } from '../../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../../shared/commands/version'
import { EVENT_NAMES } from '../../shared/ipc'
import type { Approvals, ApprovalRow } from './approvals'
import { viewOf } from './approvals'
import { auditForGeneral, type Audit, type AuditEntry } from './audit'
import type { Composite, CompositeCtx } from './dispatch'
import { statusOnly } from './dispatch'
import type { Limits } from './limits'
import type { Requests } from './requests'
import { ownerIdsOf } from './scope'
import { COMMAND_DONE_EVENT, makeCliComposites, type CliHost } from './composite/cli'
import { makeRuntimeComposites, type RuntimeHost } from './composite/runtime'
import { makeBusinessComposites, type BusinessHost, type CliDevicesHost } from './composite/business'
import { makeExtrasComposites, type ExtrasHost } from './composite/extras'
import { makeSeatComposites, type SeatHost } from './composite/seat'
import type { People } from './people'
import { flagsOfSchema, inputSchemaOf, usageOf } from './flags'
import type { CommandSpec } from '../../shared/commands/types'

export const commandsHash = (): string => createHash('sha256').update(commandsFingerprint()).digest('hex').slice(0, 16)

/** Events the CLI's watch may stream (§9): the UI's own stream minus window-only and bulky ones. */
export const WATCH_EXCLUDED = new Set(['pty:data', 'chat:ops', 'window:state', 'ui:command', 'chime:play', 'activity:changed'])

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const need = (v: unknown, what: string): string => {
  const s = str(v)
  if (!s) throw new HiveError('bad_request', `${what} is required`)
  return s
}

/** The principals (request/approval owners) a caller may see; null = all. */
function principalsOf(c: Caller): string[] | null {
  if (c.kind === 'founder' || c.kind === 'general') return null
  const own = ownerIdsOf(c)
  return own.length ? own : [callerLabel(c)]
}
function canSeeApproval(c: Caller, a: ApprovalRow): boolean {
  const p = principalsOf(c)
  return !p || p.includes(a.principal)
}
/** General sees a keys / memory / connections approval's headline, never its args (§4). */
function approvalFor(c: Caller, a: ApprovalRow): ReturnType<typeof viewOf> {
  const v = viewOf(a)
  if (c.kind !== 'general') return v
  const e = auditForGeneral({ command: a.command, channel: null, args: v.argsRedacted, undo: null } as AuditEntry)
  return e.args === null ? { ...v, argsRedacted: '' } : v
}
function auditFor(c: Caller, e: AuditEntry): AuditEntry {
  return c.kind === 'general' ? auditForGeneral(e) : e
}
function canSeeAudit(c: Caller, e: AuditEntry): boolean {
  if (c.kind === 'founder') return true
  if (c.kind === 'general') return true
  return e.callerId === callerLabel(c)
}

export interface CompositeDeps {
  approvals: Approvals
  audit: Audit
  requests: Requests
  limits: Limits
  appVersion: string
  /** the CLI phase's composites (General, wait, watch, terminals, worktrees…); absent features answer not_implemented */
  cli?: Omit<CliHost, 'appVersion'>
  /** a channel's request as JSON Schema (agent-context flags and the generated MCP tools) */
  requestSchema?(channel: string): Record<string, unknown> | null
  /** §13.3: backups, the wake queue and daemon status (set once the runtime is up; null: not available) */
  runtime?(): RuntimeHost | null
  /** §12: business show / links / logins (null: not available) */
  business?(): BusinessHost | null
  /** §12.4: paired terminals, pairing, the principia link */
  cliDevices?(): CliDevicesHost | null
  /** §12.3: the people who may act */
  people?(): People | null
  /** §12.5: browser ops, open-url, artifact share, the iOS Simulator */
  extras?(): ExtrasHost | null
  /** §1 rule 4: the principia-forum server's tools (null: no Forum) */
  seat?(): SeatHost | null
  now?(): number
}

export function makeComposites(d: CompositeDeps): Record<string, Composite> {
  return {
    ...makeCliComposites({ ...(d.cli ?? {}), appVersion: d.appVersion }),
    ...makeRuntimeComposites(() => d.runtime?.() ?? null),
    ...makeBusinessComposites(() => d.business?.() ?? null, () => d.cliDevices?.() ?? null, () => d.people?.() ?? null),
    ...makeExtrasComposites(() => d.extras?.() ?? null, d.now),
    ...makeSeatComposites(() => d.seat?.() ?? null),
    'approval.list': (args, ctx) => {
      const status = (str(args.status) ?? 'pending') as 'pending' | 'all'
      return d.approvals.list({ status, principals: principalsOf(ctx.caller) ?? undefined, companyId: str(args.companyId) ?? null }).map((a) => approvalFor(ctx.caller, a))
    },
    'approval.show': (args, ctx) => {
      const a = d.approvals.get(need(args.id, 'id'))
      if (!a || !canSeeApproval(ctx.caller, a)) throw new HiveError('not_found', 'Approval not found')
      return approvalFor(ctx.caller, a)
    },
    'approval.approve': async (args, ctx) => viewOf(await d.approvals.decide(need(args.id, 'id'), 'approve', ctx.caller.kind === 'founder' ? ctx.caller.via : 'cli')),
    'approval.deny': async (args, ctx) => viewOf(await d.approvals.decide(need(args.id, 'id'), 'deny', ctx.caller.kind === 'founder' ? ctx.caller.via : 'cli')),

    'activity.list': (args, ctx) => {
      const own = ctx.caller.kind === 'founder' || ctx.caller.kind === 'general' ? undefined : [callerLabel(ctx.caller)]
      return d.audit.list({
        companyId: str(args.companyId) ?? null,
        caller: str(args.caller),
        command: str(args.command),
        since: str(args.since),
        ...(own ? { callerIds: own } : {}),
        limit: 2000
      }).map((e) => auditFor(ctx.caller, e))
    },
    'activity.show': (args, ctx) => {
      const e = d.audit.get(need(args.id, 'id'))
      if (!e || !canSeeAudit(ctx.caller, e)) throw new HiveError('not_found', 'Activity not found')
      return auditFor(ctx.caller, e)
    },
    'activity.undo': async (args, ctx) => {
      const e = d.audit.get(need(args.id, 'id'))
      if (!e) throw new HiveError('not_found', 'Activity not found')
      if (e.outcome !== 'ok') throw new HiveError('conflict', 'Only a call that ran can be undone')
      if (!e.undo) throw new HiveError('conflict', `${e.command} cannot be undone`)
      if (e.undoneBy) throw new HiveError('conflict', 'Already undone')
      const r: CallResult = await ctx.layer.call({ v: 1, command: e.undo.path, args: e.undo.args, yes: true }, { kind: 'caller', caller: ctx.caller.kind === 'founder' ? ctx.caller : FOUNDER_CLI })
      if (!r.ok) throw new HiveError('conflict', `Undo failed: ${r.error.message}`)
      if (r.meta.auditId) d.audit.markUndone(e.id, r.meta.auditId)
      return { undone: e.id, by: r.meta.auditId ?? null, command: e.undo.path.join(' '), result: 'result' in r ? r.result : null }
    },

    'request.show': (args, ctx) => {
      const id = need(args.id, 'id')
      // a request is kept under its caller's principal (dispatch principalOf): the founder's, else the owner (session /
      // step), the token or the caller's label. General reads its own requests too, not the founder's.
      const principals = ctx.caller.kind === 'founder' ? ['founder'] : [...new Set([...ownerIdsOf(ctx.caller), ...(ctx.token ? [ctx.token.ownerId ?? ctx.token.id, ctx.token.id] : []), callerLabel(ctx.caller)].filter((x): x is string => !!x))]
      for (const p of principals) {
        const r = d.requests.get(p, id)
        if (!r) continue
        // §12.4: a window action's answer is the window's only (rows kept before statusOnly() stored it whole)
        const windowRow = r.outcome?.meta?.caller === 'founder/ui'
        const outcome = windowRow && !(ctx.caller.kind === 'founder' && ctx.caller.via === 'ui') && r.outcome ? statusOnly(r.outcome) : r.outcome
        return { requestId: r.requestId, command: r.command, status: r.status, outcome, approvalId: r.approvalId, createdAt: r.createdAt, finishedAt: r.finishedAt }
      }
      throw new HiveError('not_found', 'No request with that id')
    },

    'spend.limits': (args, ctx) => {
      const companyId = str(args.companyId) ?? callerCompany(ctx.caller) ?? ctx.decision.companyId
      const v = d.limits.values(companyId)
      if (!companyId) return { limits: v }
      return { companyId, limits: v, live: d.limits.liveAgentStarted(companyId), spentTodayUsd: Number(d.limits.spentToday(companyId).toFixed(4)) }
    },

    'spend.limits.set': (args, ctx) => {
      const companyId = str(args.companyId) ?? ctx.decision.companyId ?? null
      const RANGE = { depth: [1, 10], concurrency: [1, 50], spendUsdPerDay: [0, 10_000] } as const
      const patch: { depth?: number | null; concurrency?: number | null; spendUsdPerDay?: number | null } = {}
      for (const k of Object.keys(RANGE) as (keyof typeof RANGE)[]) {
        const v = args[k]
        if (v === undefined) continue
        if (v === null) {
          patch[k] = null
          continue
        }
        const n = typeof v === 'number' ? v : Number(v)
        const [lo, hi] = RANGE[k]
        if (!Number.isFinite(n) || n < lo || n > hi || (k !== 'spendUsdPerDay' && !Number.isInteger(n))) throw new HiveError('bad_request', `--${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is ${k === 'spendUsdPerDay' ? 'a number' : 'a whole number'} from ${lo} to ${hi}`)
        patch[k] = n
      }
      const reset = args.reset === true
      if (reset && !companyId) throw new HiveError('bad_request', '--reset drops one business\'s own limits: name it with --business')
      if (!reset && !Object.keys(patch).length) throw new HiveError('bad_request', 'Say what to change: --depth, --concurrency or --spend-usd-per-day (or --reset with --business)')
      const limits = d.limits.set(companyId, patch, reset)
      return { companyId, limits }
    },

    'agent-context': (args, ctx) => agentContext(ctx, d, { noun: str(args.noun), schemas: args.schemas === true, command: str(args.command) })
  }
}

/** §10: exactly what this caller may run (audience and scope applied). `noun` / `command` narrow it; `schemas` adds
 * each command's JSON Schema (the generated MCP tools read them a noun at a time, so no answer gets too big). */
export function agentContext(
  ctx: Pick<CompositeCtx, 'caller' | 'token'>,
  d: Pick<CompositeDeps, 'limits' | 'appVersion' | 'requestSchema'>,
  o: { noun?: string; schemas?: boolean; command?: string } = {}
): unknown {
  const c = ctx.caller
  const viaCli: Caller = c.kind === 'founder' && c.via === 'ui' ? FOUNDER_CLI : c
  const visible = COMMANDS.filter((s) => s.audience !== 'ui' && !refusal(s, viaCli))
  const picked = visible.filter((s) => (!o.noun || s.path[0] === o.noun) && (!o.command || pathKey(s.path) === o.command))
  const schemaOf = (s: CommandSpec): Record<string, unknown> | null => inputSchemaOf(s, d.requestSchema)
  const commands = picked.map((s) => {
    const schema = schemaOf(s)
    return {
      command: pathKey(s.path),
      path: s.path,
      summary: s.summary,
      usage: usageOf(s, schema),
      positionalArgs: s.positional ?? [],
      flags: flagsOfSchema(s, schema),
      risk: s.risk,
      approval: s.approval ?? (c.kind !== 'founder' ? (s.agentApproval ?? null) : null),
      scope: s.scope,
      startsAgent: !!s.startsAgent || !!s.startsAgentIf,
      ...(s.startsAgentIf ? { startsAgentIf: s.startsAgentIf } : {}),
      paged: !!s.list,
      ...(s.stream ? { stream: true } : {}),
      ...(o.schemas ? { inputSchema: schema ?? { type: 'object' } } : {}),
      examples: s.examples ?? [],
      notes: s.notes ?? []
    }
  })
  const companyId = callerCompany(c)
  return {
    schemaVersion: COMMAND_SCHEMA_STRING,
    app: { version: d.appVersion },
    commandsHash: commandsHash(),
    caller: { kind: c.kind, id: callerLabel(c), business: companyId ? { id: companyId } : null, depth: ctx.token?.depth ?? 0, expiresAt: ctx.token?.expiresAt ?? null },
    limits: d.limits.values(companyId),
    commandCount: commands.length,
    ...(o.noun || o.command ? { totalCommandCount: visible.length } : {}),
    commands,
    events: [...EVENT_NAMES.filter((e) => !WATCH_EXCLUDED.has(e)), COMMAND_DONE_EVENT],
    skill: { name: 'principia', version: COMMAND_SCHEMA_STRING, get: 'principia skills get principia' }
  }
}

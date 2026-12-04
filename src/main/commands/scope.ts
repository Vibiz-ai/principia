/**
 * CLI-FIRST.md §4: who can reach what. Every id in a request is resolved to its business from hive.db (never from what
 * the request says); an id from another business, or one that does not resolve, answers `not_found` so existence never
 * leaks. Business commands with no business named run in the caller's own; lists are filtered to what the caller sees.
 */
import { PERSONAL_COMPANY_ID } from '../../shared/company'
import { HiveError } from '../../shared/errors'
import type { Caller, CommandSpec } from '../../shared/commands/types'
import { callerCompany } from '../../shared/commands/types'
import { refusal } from '../../shared/commands/access'
import type { DB } from '../db'

export type EntityKind =
  | 'company' | 'task' | 'companyAgent' | 'department' | 'session' | 'run' | 'step' | 'workflow' | 'schedule'
  | 'liveAgent' | 'ask' | 'repo' | 'artifact' | 'authorDraft' | 'plan'

/** id prefix -> kind (src/shared/types.ts ID_PREFIX + the company module's uid prefixes). */
const PREFIX: Record<string, EntityKind> = {
  co: 'company', task: 'task', agt: 'companyAgent', dep: 'department', s: 'session', r: 'run', st: 'step', wf: 'workflow',
  sch: 'schedule', ag: 'liveAgent', ask: 'ask', repo: 'repo', art: 'artifact', adr: 'authorDraft', plan: 'plan'
}
const ID_RE = /^([a-z]+)_[A-Za-z0-9-]+$/
const ID_KEY = (k: string): boolean => k === 'id' || k === 'ids' || /Ids?$/.test(k)

export function kindOfId(id: string): EntityKind | null {
  if (id === PERSONAL_COMPANY_ID) return 'company'
  const m = ID_RE.exec(id)
  return m ? (PREFIX[m[1]!] ?? null) : null
}

/** Every entity id a request names: keys `id`, `…Id`, `…Ids` at the top level and one object level down. */
export function idsOf(req: unknown): { key: string; kind: EntityKind; id: string }[] {
  const out: { key: string; kind: EntityKind; id: string }[] = []
  const visit = (o: unknown, depth: number): void => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (ID_KEY(k)) {
        for (const x of Array.isArray(v) ? v : [v]) {
          if (typeof x !== 'string') continue
          const kind = kindOfId(x)
          if (kind) out.push({ key: k, kind, id: x })
        }
      } else if (depth < 1 && v && typeof v === 'object') visit(v, depth + 1)
    }
  }
  visit(req, 0)
  return out
}

export interface ScopeHost {
  /** the business an entity belongs to; undefined = no such entity */
  companyOf(kind: EntityKind, id: string): string | undefined
  /** the task and its descendants (parentId chain) */
  taskTree(rootTaskId: string): Set<string>
  /** who started a session / run (a caller owner id), if an agent did */
  startedBy(kind: 'session' | 'run', id: string): string | null
  /** the live agent's session / run */
  ownerOfLiveAgent(id: string): { sessionId: string | null; runId: string | null } | undefined
}

/** ScopeHost over hive.db (SQL only; tests use an in-memory db). */
export function dbScopeHost(db: DB): ScopeHost {
  const one = (sql: string, id: string): { c: string | null } | undefined => {
    try {
      return db.prepare(sql).get(id) as { c: string | null } | undefined
    } catch {
      return undefined
    }
  }
  const SQL: Record<EntityKind, string> = {
    company: 'SELECT id AS c FROM company_passports WHERE id = ?',
    task: 'SELECT company_id AS c FROM company_tasks WHERE id = ?',
    companyAgent: 'SELECT company_id AS c FROM company_agents WHERE id = ?',
    department: 'SELECT company_id AS c FROM company_departments WHERE id = ?',
    session: 'SELECT company_id AS c FROM sessions WHERE id = ?',
    run: 'SELECT company_id AS c FROM runs WHERE id = ?',
    step: 'SELECT r.company_id AS c FROM run_steps s JOIN runs r ON r.id = s.run_id WHERE s.id = ?',
    workflow: 'SELECT company_id AS c FROM workflows WHERE id = ?',
    schedule: 'SELECT company_id AS c FROM schedules WHERE id = ?',
    liveAgent: 'SELECT company_id AS c FROM agents WHERE id = ?',
    ask: 'SELECT company_id AS c FROM asks WHERE id = ?',
    repo: "SELECT COALESCE((SELECT company_id FROM company_repos WHERE repo_id = repos.id), 'co_personal') AS c FROM repos WHERE id = ?",
    artifact: 'SELECT company_id AS c FROM artifacts WHERE id = ?',
    authorDraft: 'SELECT company_id AS c FROM author_drafts WHERE id = ?',
    plan: 'SELECT company_id AS c FROM company_plans WHERE id = ?'
  }
  return {
    companyOf(kind, id) {
      if (id === PERSONAL_COMPANY_ID && kind === 'company') return PERSONAL_COMPANY_ID
      const r = one(SQL[kind], id)
      if (!r) return undefined
      return r.c ?? PERSONAL_COMPANY_ID
    },
    taskTree(root) {
      const tree = new Set<string>([root])
      try {
        const rows = db
          .prepare(
            `WITH RECURSIVE t(id) AS (SELECT ? UNION SELECT c.id FROM company_tasks c JOIN t ON json_extract(c.data, '$.parentId') = t.id)
             SELECT id FROM t LIMIT 2000`
          )
          .all(root) as { id: string }[]
        for (const r of rows) tree.add(r.id)
      } catch {
        /* the task alone */
      }
      return tree
    },
    startedBy(kind, id) {
      const r = one(`SELECT cmd_started_by AS c FROM ${kind === 'session' ? 'sessions' : 'runs'} WHERE id = ?`, id)
      return r?.c ?? null
    },
    ownerOfLiveAgent(id) {
      try {
        const r = db.prepare('SELECT session_id, run_id FROM agents WHERE id = ?').get(id) as { session_id: string | null; run_id: string | null } | undefined
        return r ? { sessionId: r.session_id, runId: r.run_id } : undefined
      } catch {
        return undefined
      }
    }
  }
}

/** The caller's own owner ids (its session / step / run), used for `mine` and for stamping what it starts. */
export function ownerIdsOf(c: Caller): string[] {
  if (c.kind === 'founder') return []
  const ids = [('sessionId' in c ? c.sessionId : null), ('stepId' in c ? c.stepId : null), ('runId' in c ? c.runId : null)]
  return ids.filter((x): x is string => !!x)
}

export interface ScopeDecision {
  /** the business the call acts in (null: app-wide or every business) */
  companyId: string | null
  /** the request, with the caller's business filled in where the command takes one */
  req: unknown
  /** filter list results to these businesses (null: no filter) */
  visible: Set<string> | null
}

const forbidden = (m: string): HiveError => new HiveError('forbidden', m)
const notFound = (): HiveError => new HiveError('not_found', 'Not found')

/** Where the command's request takes a companyId ([] top level, ['task'] one down), or null (so it can be filled in). */
export type TakesCompany = (spec: CommandSpec) => string[] | null

/**
 * §4, the matrix. Throws forbidden / not_found; returns the business and the (possibly filled-in) request.
 * Founder: everything. General: `general` commands, `general`-flagged business commands for any business and the reads
 * of any business except keys, memory and connections. Agent: its own business; `mine` only on what it is or started.
 * Task: reads in its business, writes only on its task tree (and `mine`). Slack: reads + slack-flagged writes.
 */
export function checkScope(spec: CommandSpec, caller: Caller, req: unknown, host: ScopeHost, takesCompany: TakesCompany): ScopeDecision {
  if (caller.kind === 'founder') return { companyId: companyFromReq(req, host), req, visible: null }
  const why = refusal(spec, caller)
  if (why) throw forbidden(why)
  if (spec.scope === 'any') return { companyId: null, req, visible: null }

  // resolve every id in the request to its business (from hive.db, never from the request)
  const ids = idsOf(req)
  const companies = new Set<string>()
  for (const x of ids) {
    const co = host.companyOf(x.kind, x.id)
    if (co === undefined) throw notFound()
    companies.add(co)
  }

  if (caller.kind === 'general') {
    if (spec.scope === 'mine') for (const x of ids) if (!ownsEntity(caller, x.kind, x.id, host)) throw notFound()
    return { companyId: single(companies), req, visible: null }
  }

  // agent, task, slack: their own business only; another business's id reads as not found
  const own = callerCompany(caller)!
  for (const co of companies) if (co !== own) throw notFound()
  if (spec.scope === 'mine') {
    for (const x of ids) if (x.kind !== 'company' && !ownsEntity(caller, x.kind, x.id, host)) throw notFound()
  }
  if (caller.kind === 'task' && spec.risk !== 'read' && spec.scope !== 'mine') {
    // writes only on its task and children (today's TASK_MUTATIONS rule); a new task must hang under its tree
    const tree = host.taskTree(caller.taskId)
    const taskIds = ids.filter((x) => x.kind === 'task').map((x) => x.id)
    if (!taskIds.length || !taskIds.every((t) => tree.has(t))) throw forbidden('A task run changes only its own task and its children')
  }
  const at = takesCompany(spec)
  const out = at ? fillCompany(req, at, own) : req
  return { companyId: own, req: out, visible: new Set([own]) }
}

/** Puts the business into a request where it takes one and none was given ([] top level, ['task'] one down). */
export function fillCompany(req: unknown, at: string[], companyId: string): unknown {
  const r = (req && typeof req === 'object' ? { ...(req as Record<string, unknown>) } : {}) as Record<string, unknown>
  let target = r
  for (const k of at) {
    const inner = target[k]
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return req
    target = target[k] = { ...(inner as Record<string, unknown>) }
  }
  if (target.companyId === undefined || target.companyId === null) target.companyId = companyId
  return r
}

function single(s: Set<string>): string | null {
  return s.size === 1 ? [...s][0]! : null
}
function companyFromReq(req: unknown, host: ScopeHost): string | null {
  const ids = idsOf(req)
  const co = ids.find((x) => x.kind === 'company')?.id
  if (co) return co
  for (const x of ids) {
    const c = host.companyOf(x.kind, x.id)
    if (c) return c
  }
  return null
}

/** `mine`: the caller's own session/run, what it started, a live agent of those, its task tree. */
export function ownsEntity(caller: Caller, kind: EntityKind, id: string, host: ScopeHost): boolean {
  const mine = ownerIdsOf(caller)
  if (kind === 'session' || kind === 'run') {
    if (mine.includes(id)) return true
    const by = host.startedBy(kind, id)
    return !!by && mine.includes(by)
  }
  if (kind === 'step') return 'stepId' in caller && caller.stepId === id
  if (kind === 'liveAgent') {
    const o = host.ownerOfLiveAgent(id)
    if (!o) return false
    return (!!o.sessionId && ownsEntity(caller, 'session', o.sessionId, host)) || (!!o.runId && ownsEntity(caller, 'run', o.runId, host))
  }
  if (kind === 'task') return caller.kind === 'task' ? host.taskTree(caller.taskId).has(id) : true
  // everything else is a business object: business scope already checked it
  return true
}

/**
 * Lists: drop rows of businesses the caller does not see (a top-level array, or `{ items: [...] }`). Rows without a
 * companyId stay (app-wide rows); defense in depth under the request's companyId filter.
 */
export function filterVisible(result: unknown, visible: Set<string> | null): unknown {
  if (!visible) return result
  const keep = (row: unknown): boolean => {
    if (!row || typeof row !== 'object') return true
    const r = row as { companyId?: unknown; id?: unknown }
    // a business row itself (business list) is its own company
    const co = r.companyId ?? (typeof r.id === 'string' && kindOfId(r.id) === 'company' ? r.id : undefined)
    return typeof co !== 'string' || visible.has(co)
  }
  if (Array.isArray(result)) return result.filter(keep)
  if (result && typeof result === 'object' && Array.isArray((result as { items?: unknown }).items)) {
    return { ...(result as object), items: (result as { items: unknown[] }).items.filter(keep) }
  }
  return result
}

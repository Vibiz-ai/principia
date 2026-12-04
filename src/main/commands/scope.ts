/**
 * CLI-FIRST.md §4: who can reach what. Every id in a request is resolved to its business from hive.db (never from what
 * the request says); an id from another business, or one that does not resolve, answers `not_found` so existence never
 * leaks. Business commands with no business named run in the caller's own; lists are filtered to what the caller sees.
 */
import fs from 'node:fs'
import path from 'node:path'
import { PERSONAL_COMPANY_ID } from '../../shared/company'
import { HiveError } from '../../shared/errors'
import type { Caller, CommandSpec } from '../../shared/commands/types'
import { callerCompany } from '../../shared/commands/types'
import { refusal } from '../../shared/commands/access'
import type { DB } from '../db'

export type EntityKind =
  | 'company' | 'task' | 'companyAgent' | 'department' | 'session' | 'run' | 'step' | 'workflow' | 'schedule'
  | 'liveAgent' | 'ask' | 'repo' | 'artifact' | 'authorDraft' | 'plan'
  | 'forumMessage' | 'forumChannel' | 'forumMember' | 'forumInvite' | 'worktree' | 'slackDraft' | 'slackTrigger'
  /** a past Claude conversation (a UUID, no prefix): named by the spec's idKinds; its business is its folder's */
  | 'history'

/**
 * id prefix -> kind (src/shared/types.ts ID_PREFIX, the company module's uid prefixes, forum/store.ts forumId).
 * Deliberately not here: prof_ (agent profiles are app-wide, no business), ment_/mfa_/mrel_/mgr_ (memory ids live in
 * the memory store of the business the request names, and that companyId is checked like every other id).
 */
const PREFIX: Record<string, EntityKind> = {
  co: 'company', task: 'task', agt: 'companyAgent', dep: 'department', s: 'session', r: 'run', st: 'step', wf: 'workflow',
  sch: 'schedule', ag: 'liveAgent', ask: 'ask', repo: 'repo', art: 'artifact', adr: 'authorDraft', plan: 'plan',
  fmsg: 'forumMessage', fch: 'forumChannel', fmb: 'forumMember', finv: 'forumInvite', wt: 'worktree', sdr: 'slackDraft',
  stg: 'slackTrigger'
}
const KINDS = new Set<string>([...Object.values(PREFIX), 'history'])
const ID_RE = /^([a-z]+)_[A-Za-z0-9-]+$/
const ID_KEY = (k: string): boolean => k === 'id' || k === 'ids' || /Ids?$/.test(k)

export function kindOfId(id: string): EntityKind | null {
  if (id === PERSONAL_COMPANY_ID) return 'company'
  const m = ID_RE.exec(id)
  return m ? (PREFIX[m[1]!] ?? null) : null
}

/**
 * Every entity id a request names: keys `id`, `…Id`, `…Ids` at any depth (objects and arrays of objects: a schedule's
 * `input.target.workflowId`, a draft's `nodes[]`). A bare `id` counts at the top level and in a nested object; inside
 * an array it is the row's own name (a workflow node's slug), not a reference. `idKinds` (from the spec) names the kind
 * of top-level ids that carry no prefix, e.g. `{ id: 'history' }` for a conversation's UUID.
 */
export function idsOf(req: unknown, idKinds?: Readonly<Record<string, string>>): { key: string; kind: EntityKind; id: string }[] {
  const out: { key: string; kind: EntityKind; id: string }[] = []
  const visit = (o: unknown, depth: number, inArray: boolean): void => {
    if (depth > 8 || !o || typeof o !== 'object') return
    if (Array.isArray(o)) {
      for (const x of o) if (x && typeof x === 'object') visit(x, depth + 1, true)
      return
    }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const named = depth === 0 ? idKinds?.[k] : undefined
      if (named && KINDS.has(named)) {
        for (const x of Array.isArray(v) ? v : [v]) if (typeof x === 'string' && x) out.push({ key: k, kind: named as EntityKind, id: x })
      } else if (named) {
        // a key the spec names as no entity (`{ id: 'request' }`: a request id, whose r_… is not a run): never resolved
        continue
      } else if (ID_KEY(k) && !(k === 'id' && inArray)) {
        for (const x of Array.isArray(v) ? v : [v]) {
          if (typeof x !== 'string') continue
          const kind = kindOfId(x)
          if (kind) out.push({ key: k, kind, id: x })
        }
      } else if (v && typeof v === 'object') visit(v, depth + 1, inArray)
    }
  }
  visit(req, 0, false)
  return out
}

/** Keys whose string value names a folder or a repository (a repo id, or an absolute path inside a repo). */
const FOLDER_KEY = new Set(['cwd', 'repo', 'repoPath', 'folder', 'dir'])
const TEMPLATE_RE = /^\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}$/

/**
 * Every folder a request names, at any depth: `cwd`, `repo` (a draft's `worktree.repo`) and the like, a `repo`-typed
 * input's default, and the values of an `inputs` map (a run or schedule target's inputs). Templates (`{{inputs.x}}`)
 * name nothing by themselves: the input they point at is checked where it is given.
 */
export function foldersOf(req: unknown): string[] {
  const out: string[] = []
  const add = (v: unknown): void => {
    if (typeof v !== 'string') return
    const s = v.trim()
    if (!s || TEMPLATE_RE.test(s)) return
    if (s.startsWith('/') || kindOfId(s) === 'repo') out.push(s)
  }
  const visit = (o: unknown, depth: number): void => {
    if (depth > 8 || !o || typeof o !== 'object') return
    if (Array.isArray(o)) {
      for (const x of o) visit(x, depth + 1)
      return
    }
    const r = o as Record<string, unknown>
    if (r.type === 'repo' && typeof r.name === 'string') add(r.default)
    for (const [k, v] of Object.entries(r)) {
      if (FOLDER_KEY.has(k)) add(v)
      else if (k === 'inputs' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const x of Object.values(v as Record<string, unknown>)) add(x)
      } else if (v && typeof v === 'object') visit(v, depth + 1)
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
  /** the businesses the connected Slack workspace(s) are linked to (doc §11: "the business Slack is linked to") */
  slackCompanies?(): Set<string>
  /** the business of a repo row (history list rows carry their repo) */
  companyOfRepo?(repoId: string): string | undefined
  /**
   * The business of a folder: the business of the repository it is in (the longest repo path wins, symlinks
   * resolved), undefined when it is in no repository (a scratch folder belongs to nobody).
   */
  companyOfFolder?(folder: string): string | undefined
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
    plan: 'SELECT company_id AS c FROM company_plans WHERE id = ?',
    forumMessage: 'SELECT company_id AS c FROM forum_messages WHERE id = ?',
    forumChannel: 'SELECT company_id AS c FROM forum_channels WHERE id = ?',
    forumMember: 'SELECT company_id AS c FROM forum_members WHERE id = ?',
    forumInvite: 'SELECT company_id AS c FROM forum_invites WHERE id = ?',
    worktree: `SELECT COALESCE((SELECT company_id FROM runs WHERE id = w.run_id),
      (SELECT company_id FROM company_repos WHERE repo_id = w.repo_id), '${PERSONAL_COMPANY_ID}') AS c FROM worktrees w WHERE w.id = ?`,
    slackDraft: `SELECT COALESCE((SELECT company_id FROM sessions WHERE id = d.session_id), (SELECT company_id FROM runs WHERE id = d.run_id),
      (SELECT r.company_id FROM run_steps s JOIN runs r ON r.id = s.run_id WHERE s.id = d.step_id),
      (SELECT company_id FROM slack_workspaces WHERE team_id = d.team_id)) AS c FROM slack_drafts d WHERE d.id = ?`,
    slackTrigger: `SELECT COALESCE((SELECT company_id FROM workflows WHERE id = t.workflow_id),
      (SELECT company_id FROM slack_workspaces WHERE company_id IS NOT NULL LIMIT 1)) AS c FROM slack_triggers t WHERE t.id = ?`,
    // a conversation's business is the business of the repo its folder is in (the longest repo path wins); a folder
    // in no business's repo is General's. Codex conversations are not indexed here: they read as General's too.
    history: `SELECT (SELECT cr.company_id FROM repos r JOIN company_repos cr ON cr.repo_id = r.id
      WHERE h.cwd = r.path OR substr(h.cwd, 1, length(r.path) + 1) = r.path || '/' ORDER BY length(r.path) DESC LIMIT 1) AS c
      FROM claude_history h WHERE h.session_id = ? ORDER BY h.mtime_ms DESC LIMIT 1`
  }
  const host: ScopeHost = {
    companyOf(kind, id) {
      if (id === PERSONAL_COMPANY_ID && kind === 'company') return PERSONAL_COMPANY_ID
      const r = one(SQL[kind], id)
      // an unknown conversation id is General's (nobody else's): business callers get not_found, General goes on
      if (!r) return kind === 'history' ? PERSONAL_COMPANY_ID : undefined
      return r.c ?? PERSONAL_COMPANY_ID
    },
    slackCompanies() {
      try {
        const rows = db.prepare('SELECT company_id AS c FROM slack_workspaces').all() as { c: string | null }[]
        return new Set(rows.map((r) => r.c || PERSONAL_COMPANY_ID))
      } catch {
        return new Set()
      }
    },
    companyOfRepo(repoId) {
      return host.companyOf('repo', repoId)
    },
    companyOfFolder(folder) {
      if (kindOfId(folder) === 'repo') return host.companyOf('repo', folder)
      let repos: { id: string; path: string }[]
      try {
        repos = db.prepare('SELECT id, path FROM repos').all() as { id: string; path: string }[]
      } catch {
        return undefined
      }
      const forms = (p: string): string[] => {
        const plain = path.resolve(p)
        let real = plain
        try {
          real = fs.realpathSync(plain)
        } catch {
          // a folder that does not exist yet: its nearest existing parent's real path, plus the rest
          let up = plain
          const rest: string[] = []
          while (up !== path.dirname(up)) {
            rest.unshift(path.basename(up))
            up = path.dirname(up)
            try {
              real = path.join(fs.realpathSync(up), ...rest)
              break
            } catch {
              /* keep climbing */
            }
          }
        }
        return [...new Set([plain, real])]
      }
      const mine = forms(folder)
      let best: { id: string; len: number } | null = null
      for (const r of repos) {
        if (!r.path) continue
        for (const root of forms(r.path)) {
          const hit = mine.some((m) => m === root || m.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
          if (hit && (!best || root.length > best.len)) best = { id: r.id, len: root.length }
        }
      }
      return best ? host.companyOf('repo', best.id) : undefined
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
  return host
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

/** slack commands any business may run: is Slack connected, and to which business (no Slack content) */
const SLACK_OPEN = new Set(['status', 'company'])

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
  const ids = idsOf(req, spec.idKinds)
  const companies = new Set<string>()
  for (const x of ids) {
    const co = host.companyOf(x.kind, x.id)
    if (co === undefined) throw notFound()
    companies.add(co)
  }
  // folders resolve too: a cwd inside another business's repository is that business's (a folder in no repo is nobody's)
  if (host.companyOfFolder) {
    for (const f of foldersOf(req)) {
      const co = host.companyOfFolder(f)
      if (co !== undefined) companies.add(co)
      else if (kindOfId(f) === 'repo') throw notFound()
    }
  }

  if (caller.kind === 'general') {
    // §4: General never reaches a business's sign-ins. A business's browser profile holds them (its cookie jar, its
    // signed-in pages), so General's browser is General's own; a business's browser is that business's agents'
    if (spec.path[0] === 'browser') {
      const named = req && typeof req === 'object' ? (req as { companyId?: unknown }).companyId : undefined
      const other = [...companies].some((c) => c !== PERSONAL_COMPANY_ID) || (typeof named === 'string' && named !== PERSONAL_COMPANY_ID)
      if (other) throw forbidden('General cannot use a business\'s browser (its sign-ins are that business\'s): start the work in the business with principia business ask')
    }
    // generalAny (§4): General reads, sends to, stops and waits on any chat of any business, not only its own
    if (spec.scope === 'mine' && !spec.generalAny) for (const x of ids) if (!ownsEntity(caller, x.kind, x.id, host)) throw notFound()
    return { companyId: single(companies), req, visible: null }
  }

  // agent, task, slack: their own business only; another business's id reads as not found
  const own = callerCompany(caller)!
  for (const co of companies) if (co !== own) throw notFound()
  // Slack's messages, channels and drafts belong to the business Slack is linked to (§11); only status says more
  if (spec.path[0] === 'slack' && !SLACK_OPEN.has(spec.path[1] ?? '') && host.slackCompanies && !host.slackCompanies().has(own)) throw notFound()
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
 * §11 "B (agents: M)": a business caller's own rows of a list (spec.listMine). `session`: a row is a session (its id);
 * `owner`: a row names its session / run / step (an ask). Founder and General see every row. Rows that name none of
 * these stay (they belong to no session).
 */
export function filterMine(result: unknown, caller: Caller, mode: 'session' | 'owner' | undefined, host: ScopeHost): unknown {
  if (!mode || caller.kind === 'founder' || caller.kind === 'general') return result
  const keep = (row: unknown): boolean => {
    if (!row || typeof row !== 'object') return true
    const r = row as { id?: unknown; sessionId?: unknown; runId?: unknown; stepId?: unknown }
    if (mode === 'session') return typeof r.id !== 'string' || ownsEntity(caller, 'session', r.id, host)
    const s = typeof r.sessionId === 'string' && r.sessionId ? r.sessionId : null
    const run = typeof r.runId === 'string' && r.runId ? r.runId : null
    const step = typeof r.stepId === 'string' && r.stepId ? r.stepId : null
    if (!s && !run && !step) return true
    return (!!s && ownsEntity(caller, 'session', s, host)) || (!!run && ownsEntity(caller, 'run', run, host)) || (!!step && ownsEntity(caller, 'step', step, host))
  }
  if (Array.isArray(result)) return result.filter(keep)
  if (result && typeof result === 'object' && Array.isArray((result as { items?: unknown }).items)) {
    const items = (result as { items: unknown[] }).items
    const kept = items.filter(keep)
    const out: Record<string, unknown> = { ...(result as object), items: kept }
    if (kept.length !== items.length && typeof out.total === 'number') out.total = kept.length
    return out
  }
  return result
}

/**
 * Lists: drop rows of businesses the caller does not see (a top-level array, or `{ items: [...] }`). A row's business
 * is its companyId, a business row's own id, else its repo's business (history rows); a row with a folder (`cwd`) but
 * neither is General's. Rows with none of these stay (app-wide rows); defense in depth under the request's filter.
 */
export function filterVisible(result: unknown, visible: Set<string> | null, host?: Pick<ScopeHost, 'companyOfRepo'>): unknown {
  if (!visible) return result
  const keep = (row: unknown): boolean => {
    if (!row || typeof row !== 'object') return true
    const r = row as { companyId?: unknown; id?: unknown; repoId?: unknown; cwd?: unknown }
    // a business row itself (business list) is its own company
    let co = r.companyId ?? (typeof r.id === 'string' && kindOfId(r.id) === 'company' ? r.id : undefined)
    if (co === undefined && typeof r.repoId === 'string' && host?.companyOfRepo) co = host.companyOfRepo(r.repoId) ?? PERSONAL_COMPANY_ID
    if (co === undefined && 'cwd' in r && 'repoId' in r) co = PERSONAL_COMPANY_ID
    return typeof co !== 'string' || visible.has(co)
  }
  if (Array.isArray(result)) return result.filter(keep)
  if (result && typeof result === 'object' && Array.isArray((result as { items?: unknown }).items)) {
    const items = (result as { items: unknown[] }).items
    const kept = items.filter(keep)
    const out: Record<string, unknown> = { ...(result as object), items: kept }
    if (kept.length !== items.length && typeof out.total === 'number') out.total = kept.length
    return out
  }
  return result
}

/**
 * App-wide answers (scope `any`, e.g. `status`) for a business caller: nothing about other businesses. Drops object
 * keys that are another business's id (activeByCompany, nextFireByCompany, …) and rows of another business, at any
 * depth.
 */
export function onlyOwnBusiness(v: unknown, own: string, depth = 0): unknown {
  if (depth > 12 || !v || typeof v !== 'object') return v
  if (Array.isArray(v)) {
    return v
      .filter((x) => !(x && typeof x === 'object' && typeof (x as { companyId?: unknown }).companyId === 'string' && (x as { companyId: string }).companyId !== own))
      .map((x) => onlyOwnBusiness(x, own, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k !== own && kindOfId(k) === 'company') continue
    out[k] = onlyOwnBusiness(x, own, depth + 1)
  }
  return out
}

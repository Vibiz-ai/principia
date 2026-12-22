/**
 * The v1 reader. Opens Principia v1's hive.db READ-ONLY (sqlite readOnly + PRAGMA query_only) and returns the rows the
 * importer needs. It never selects secret values: company_secrets / secrets are read by name and label only (the
 * cipher and masked columns are never queried).
 */
import { DatabaseSync } from 'node:sqlite'

export type V1Adapter = 'claude' | 'codex' | 'cursor' | 'gemini' | 'shell'

export interface V1Profile {
  id: string
  name: string
  adapter: V1Adapter
  model: string | null
}

export interface V1Repo {
  id: string
  name: string
  path: string
  companyId: string | null
}

export interface V1Company {
  id: string
  name: string
  slug: string | null
  system: string | null
  archived: boolean
}

/** v1 ScheduleWhen */
export type V1When = { kind: 'cron'; cron: string; tz?: string | null } | { kind: 'at'; at: string }

/** v1 ScheduleTarget = (PromptTarget | WorkflowTarget) & { mode?, agentId? } */
export type V1Target =
  | { kind: 'prompt'; profileId: string; repoId: string | null; prompt: string; secretNames?: string[]; mode?: string; agentId?: string | null }
  | { kind: 'workflow'; workflowId: string; inputs?: Record<string, string>; mode?: string; agentId?: string | null }

export interface V1Schedule {
  id: string
  name: string
  target: V1Target | null
  when: V1When | null
  presetKind: string | null
  enabled: boolean
  lastFireAt: string | null
  nextFireAt: string | null
  companyId: string | null
  /** set when target_json / when_json could not be parsed */
  parseError: string | null
}

export interface V1WorkflowInput {
  name: string
  label?: string
  default?: string
  type?: string
}

/** A v1 workflow node, loosely typed: the converter checks each field it uses. */
export interface V1Node {
  id: string
  type: string
  label?: string
  after?: string[]
  cwd?: string | null
  timeoutMin?: number
  isolate?: string | null
  profileId?: string | null
  prompt?: string
  participants?: { profileId: string; label: string }[]
  topic?: string
  rounds?: number
  final?: string
  command?: string | null
  target?: string
  criteria?: string
  maxRetries?: number
  lang?: string | null
  until?: string
  pattern?: string | null
  intervalSec?: number
  onTimeout?: string
  title?: string
  message?: string
  slack?: unknown
}

export interface V1Workflow {
  id: string
  name: string
  description: string
  inputs: V1WorkflowInput[]
  nodes: V1Node[]
  worktree: { repo: string; base?: string | null; pushBranches?: string[] | null } | null
  companyId: string | null
  parseError: string | null
}

export interface V1CompanyAgent {
  id: string
  companyId: string
  kind: string
  refId: string
  name: string
  archived: boolean
  paused: boolean
  instructions: string
  persona: { name?: string; personality?: string; bio?: string } | null
  autonomy: string | null
  defaultRepoId: string | null
  runMinutes: number | null
}

export interface V1SecretName {
  /** null = a shared key (the `secrets` table) */
  companyId: string | null
  name: string
  label: string
}

export interface V1Snapshot {
  source: string
  readAt: string
  schedules: V1Schedule[]
  workflows: V1Workflow[]
  profiles: V1Profile[]
  repos: V1Repo[]
  companies: V1Company[]
  agents: V1CompanyAgent[]
  secrets: V1SecretName[]
}

type Row = Record<string, unknown>

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

function parse<T>(raw: unknown): { value: T | null; error: string | null } {
  if (raw === null || raw === undefined) return { value: null, error: null }
  try {
    return { value: JSON.parse(String(raw)) as T, error: null }
  } catch (e) {
    return { value: null, error: (e as Error).message }
  }
}

/** Opens hive.db read-only. Throws if the file does not exist (readOnly never creates a file). */
export function openReadOnly(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true })
  db.exec('PRAGMA query_only = ON')
  return db
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Row[]
  return new Set(rows.map((r) => String(r.name)))
}

/** Reads everything the importer needs in one read-only pass, then closes the file. */
export function readV1(path: string, now: Date = new Date()): V1Snapshot {
  const db = openReadOnly(path)
  try {
    const has = (t: string): boolean => tableColumns(db, t).size > 0
    const col = (t: string, c: string): boolean => tableColumns(db, t).has(c)
    const all = (sql: string): Row[] => db.prepare(sql).all() as Row[]

    const profiles: V1Profile[] = has('profiles')
      ? all('SELECT id, name, adapter, model FROM profiles').map((r) => ({
          id: String(r.id),
          name: String(r.name),
          adapter: String(r.adapter) as V1Adapter,
          model: str(r.model),
        }))
      : []

    const companyOfRepo = new Map<string, string>()
    if (has('company_repos')) for (const r of all('SELECT repo_id, company_id FROM company_repos')) companyOfRepo.set(String(r.repo_id), String(r.company_id))

    const repos: V1Repo[] = has('repos')
      ? all('SELECT id, name, path FROM repos ORDER BY added_at, id').map((r) => ({
          id: String(r.id),
          name: String(r.name),
          path: String(r.path),
          companyId: companyOfRepo.get(String(r.id)) ?? null,
        }))
      : []

    const companies: V1Company[] = has('company_passports')
      ? all(`SELECT id, data, slug, ${col('company_passports', 'system') ? 'system' : 'NULL AS system'}, ${col('company_passports', 'archived_at') ? 'archived_at' : 'NULL AS archived_at'} FROM company_passports ORDER BY ${col('company_passports', 'sort_order') ? 'sort_order, ' : ''}id`).map((r) => {
          const data = parse<{ name?: string }>(r.data).value
          return {
            id: String(r.id),
            name: typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : String(r.slug ?? r.id),
            slug: str(r.slug),
            system: str(r.system),
            archived: r.archived_at !== null && r.archived_at !== undefined,
          }
        })
      : []

    const schedCompany = col('schedules', 'company_id') ? 'company_id' : 'NULL AS company_id'
    const schedules: V1Schedule[] = all(
      `SELECT id, name, target_json, when_json, preset_json, enabled, last_fire_at, next_fire_at, ${schedCompany} FROM schedules ORDER BY created_at, id`,
    ).map((r) => {
      const t = parse<V1Target>(r.target_json)
      const w = parse<V1When>(r.when_json)
      const p = parse<{ kind?: string }>(r.preset_json)
      const parseError = t.error ? `target_json: ${t.error}` : w.error ? `when_json: ${w.error}` : null
      return {
        id: String(r.id),
        name: String(r.name),
        target: t.value,
        when: w.value,
        presetKind: typeof p.value?.kind === 'string' ? p.value.kind : null,
        enabled: Number(r.enabled) === 1,
        lastFireAt: str(r.last_fire_at),
        nextFireAt: str(r.next_fire_at),
        companyId: str(r.company_id),
        parseError,
      }
    })

    const wfExtra = [col('workflows', 'worktree_json') ? 'worktree_json' : 'NULL AS worktree_json', col('workflows', 'company_id') ? 'company_id' : 'NULL AS company_id'].join(', ')
    const workflows: V1Workflow[] = all(`SELECT id, name, description, inputs_json, nodes_json, ${wfExtra} FROM workflows ORDER BY created_at, id`).map((r) => {
      const inputs = parse<V1WorkflowInput[]>(r.inputs_json)
      const nodes = parse<V1Node[]>(r.nodes_json)
      const wt = parse<V1Workflow['worktree']>(r.worktree_json)
      const parseError = inputs.error ? `inputs_json: ${inputs.error}` : nodes.error ? `nodes_json: ${nodes.error}` : wt.error ? `worktree_json: ${wt.error}` : null
      return {
        id: String(r.id),
        name: String(r.name),
        description: String(r.description ?? ''),
        inputs: Array.isArray(inputs.value) ? inputs.value : [],
        nodes: Array.isArray(nodes.value) ? nodes.value : [],
        worktree: wt.value && typeof wt.value === 'object' ? wt.value : null,
        companyId: str(r.company_id),
        parseError,
      }
    })

    const agents: V1CompanyAgent[] = has('company_agents')
      ? all('SELECT id, company_id, kind, ref_id, name, archived_at, paused_at, data FROM company_agents ORDER BY created_at, id').map((r) => {
          const d =
            parse<{ instructions?: string; persona?: V1CompanyAgent['persona']; autonomy?: string; defaultRepoId?: string | null; limits?: { runMinutes?: number } }>(r.data)
              .value ?? {}
          return {
            id: String(r.id),
            companyId: String(r.company_id),
            kind: String(r.kind),
            refId: String(r.ref_id),
            name: String(r.name),
            archived: r.archived_at !== null && r.archived_at !== undefined,
            paused: r.paused_at !== null && r.paused_at !== undefined,
            instructions: typeof d.instructions === 'string' ? d.instructions : '',
            persona: d.persona && typeof d.persona === 'object' ? d.persona : null,
            autonomy: typeof d.autonomy === 'string' ? d.autonomy : null,
            defaultRepoId: typeof d.defaultRepoId === 'string' ? d.defaultRepoId : null,
            runMinutes: typeof d.limits?.runMinutes === 'number' ? d.limits.runMinutes : null,
          }
        })
      : []

    // names and labels only: never the cipher or masked columns
    const secrets: V1SecretName[] = [
      ...(has('company_secrets')
        ? all('SELECT company_id, name, label FROM company_secrets ORDER BY company_id, name').map((r) => ({ companyId: String(r.company_id), name: String(r.name), label: String(r.label ?? '') }))
        : []),
      ...(has('secrets') ? all('SELECT name, label FROM secrets ORDER BY name').map((r) => ({ companyId: null, name: String(r.name), label: String(r.label ?? '') })) : []),
    ]

    return { source: path, readAt: now.toISOString(), schedules, workflows, profiles, repos, companies, agents, secrets }
  } finally {
    db.close()
  }
}

/** Reads one schedule's enabled flag and fire times (read-only), for the move operation's checks. */
export function readV1ScheduleState(path: string, id: string): { enabled: boolean; lastFireAt: string | null; nextFireAt: string | null } | null {
  const db = openReadOnly(path)
  try {
    const r = db.prepare('SELECT enabled, last_fire_at, next_fire_at FROM schedules WHERE id = ?').get(id) as Row | undefined
    return r ? { enabled: Number(r.enabled) === 1, lastFireAt: str(r.last_fire_at), nextFireAt: str(r.next_fire_at) } : null
  } finally {
    db.close()
  }
}

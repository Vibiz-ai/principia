/** A command layer over an in-memory hive.db with fake handlers (no Electron). */
import Database from 'better-sqlite3'
import { openDatabase, type DB } from '../../db'
import { REQUEST_SCHEMAS, zodErrors } from '../../ipcSchemas'
import { HiveError } from '../../../shared/errors'
import type { InvokeChannel } from '../../../shared/ipc'
import type { Caller } from '../../../shared/commands/types'
import { Approvals, type AskSink } from '../approvals'
import { Audit } from '../audit'
import { makeComposites } from '../composites'
import { CommandLayer, type AgentRoute, type PeerCheck } from '../dispatch'
import { Limits } from '../limits'
import { Requests } from '../requests'
import { dbScopeHost } from '../scope'
import { Tokens } from '../tokens'
import { companyPath, topFields } from '../schemaShape'
import type { CliHost } from '../composite/cli'
import type { RuntimeHost } from '../composite/runtime'
import type { BusinessHost, CliDevicesHost } from '../composite/business'
import { People } from '../people'
import { businessIdByName } from '../businessName'
import type { ExtrasHost } from '../composite/extras'
import type { SeatHost } from '../composite/seat'

export let nativeOk = true
try {
  new Database(':memory:').close()
} catch {
  nativeOk = false
}

const NOW = '2026-12-01T10:00:00.000Z'

/** Inserts a row filling NOT NULL columns it was not given (TEXT 'x', INTEGER 0). */
export function row(db: DB, table: string, values: Record<string, unknown>): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[]
  const v: Record<string, unknown> = { ...values }
  for (const c of cols) {
    if (c.name in v || !c.notnull || c.dflt_value !== null) continue
    v[c.name] = /INT/i.test(c.type) ? 0 : c.name.endsWith('_at') ? NOW : c.name.endsWith('_json') ? '{}' : 'x'
  }
  const keys = Object.keys(v)
  db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => v[k] as never))
}

export const CO_A = 'co_acme'
export const CO_B = 'co_beta'

export function seed(db: DB): void {
  for (const [id, name] of [[CO_A, 'Acme'], [CO_B, 'Beta']] as const) row(db, 'company_passports', { id, data: JSON.stringify({ id, name }) })
  const session = (id: string, company: string | null, extra: Record<string, unknown> = {}): void =>
    row(db, 'sessions', { id, title: id, profile_id: 'prof_1', adapter: 'claude', cwd: '/tmp', status: 'running', cols: 80, rows: 24, started_at: NOW, artifacts_dir: '/tmp', log_path: '/tmp/l', company_id: company, ...extra })
  session('s_agenta', CO_A)
  session('s_agentb', CO_B)
  session('s_general', 'co_personal')
  session('s_taska', CO_A, { task_id: 'task_parent' })
  const task = (id: string, company: string, parentId: string | null = null): void => row(db, 'company_tasks', { id, company_id: company, data: JSON.stringify({ id, title: id, parentId, companyId: company }) })
  task('task_parent', CO_A)
  task('task_child', CO_A, 'task_parent')
  task('task_other', CO_A)
  task('task_beta', CO_B)
  row(db, 'workflows', { id: 'wf_acme', name: 'Weekly digest', created_at: NOW, updated_at: NOW, company_id: CO_A })
  row(db, 'workflows', { id: 'wf_beta', name: 'Beta digest', created_at: NOW, updated_at: NOW, company_id: CO_B })
}

export const AGENT_A: Caller = { kind: 'agent', companyId: CO_A, sessionId: 's_agenta', agentId: null, runId: null, stepId: null, personId: 'founder' }
export const AGENT_B: Caller = { kind: 'agent', companyId: CO_B, sessionId: 's_agentb', agentId: null, runId: null, stepId: null, personId: 'founder' }
export const GENERAL: Caller = { kind: 'general', sessionId: 's_general', personId: 'founder' }
export const TASK_A: Caller = { kind: 'task', companyId: CO_A, taskId: 'task_parent', runId: null, stepId: null, sessionId: 's_taska', personId: 'founder' }
export const SLACK_A: Caller = { kind: 'slack', companyId: CO_A, runId: null, sessionId: null, triggerId: null, personId: 'founder' }

export type FakeHandler = (req: unknown) => unknown
export interface Fixture {
  db: DB
  layer: CommandLayer
  tokens: Tokens
  approvals: Approvals
  requests: Requests
  audit: Audit
  limits: Limits
  calls: { channel: string; req: unknown }[]
  handlers: Map<string, FakeHandler>
  asks: { opened: { id: string; approvalId: string }[]; closed: { id: string; outcome: string }[] }
  clock: { now: number }
}

export function parse(channel: InvokeChannel, raw: unknown): unknown {
  const r = REQUEST_SCHEMAS[channel].safeParse(raw)
  if (!r.success) throw new HiveError('bad_request', zodErrors(r.error).map((e) => `${e.path}: ${e.message}`).join('; '))
  return r.data
}

export function makeFixture(o: { file?: string; peerCheck?: PeerCheck; peerStatus?: 'ok' | 'unavailable'; handlers?: Record<string, FakeHandler>; noSeed?: boolean; agentRoutes?: Record<string, AgentRoute>; cli?: Omit<CliHost, 'appVersion'>; requestSchema?: (channel: string) => Record<string, unknown> | null; runtime?: RuntimeHost; business?: BusinessHost; cliDevices?: (f: { tokens: Tokens }) => CliDevicesHost; people?: boolean; extras?: ExtrasHost; seat?: SeatHost; businesses?: { id: string; name: string }[] } = {}): Fixture {
  const db = openDatabase(o.file ?? ':memory:')
  if (!o.noSeed) seed(db)
  const clock = { now: Date.parse(NOW) }
  const now = (): number => clock.now
  const calls: Fixture['calls'] = []
  const handlers = new Map<string, FakeHandler>(Object.entries(o.handlers ?? {}))
  const tokens = new Tokens(db, { now })
  const requests = new Requests(db, now)
  const audit = new Audit(db, (s) => s.replace(/sk-[a-z0-9]+/g, '••••'), now)
  const approvals = new Approvals(db, now)
  const limits = new Limits(db, now)
  const asks: Fixture['asks'] = { opened: [], closed: [] }
  const people = new People(db)
  const sink: AskSink = {
    open: (a) => {
      const id = `ask_${asks.opened.length + 1}`
      asks.opened.push({ id, approvalId: a.id })
      return id
    },
    close: (id, outcome) => void asks.closed.push({ id, outcome })
  }
  approvals.setSink(sink)
  const layer = new CommandLayer({
    db,
    invoke: async (channel, req) => {
      calls.push({ channel, req })
      const h = handlers.get(channel)
      if (!h) return { channel, req }
      return await h(req)
    },
    parse,
    takesCompany: (ch) => companyPath(REQUEST_SCHEMAS[ch] as never),
    fieldsOf: (ch) => topFields(REQUEST_SCHEMAS[ch] as never),
    scopeHost: dbScopeHost(db),
    tokens,
    approvals,
    requests,
    audit,
    limits,
    composites: makeComposites({
      approvals,
      audit,
      requests,
      limits,
      appVersion: '0.0.0-test',
      ...(o.cli ? { cli: o.cli } : {}),
      ...(o.requestSchema ? { requestSchema: o.requestSchema } : {}),
      ...(o.runtime ? { runtime: () => o.runtime ?? null } : {}),
      ...(o.business ? { business: () => o.business ?? null } : {}),
      ...(o.cliDevices ? { cliDevices: () => o.cliDevices!({ tokens }) } : {}),
      ...(o.people ? { people: () => people } : {}),
      ...(o.extras ? { extras: () => o.extras ?? null } : {}),
      ...(o.seat ? { seat: () => o.seat ?? null } : {}),
      now
    }),
    ...(o.people ? { people } : {}),
    // the real resolution (wire.ts): id, name, or a unique part of the name
    companyIdOf: (q) => businessIdByName(o.businesses ?? [{ id: CO_A, name: 'Acme' }, { id: CO_B, name: 'Beta' }], q),
    peerCheck: o.peerCheck ?? null,
    ...(o.peerStatus ? { peerStatus: () => o.peerStatus! } : {}),
    ...(o.agentRoutes ? { agentRoutes: o.agentRoutes } : {}),
    companyName: (id) => (id === CO_A ? 'Acme' : id === CO_B ? 'Beta' : null),
    now
  })
  return { db, layer, tokens, approvals, requests, audit, limits, calls, handlers, asks, clock }
}

/** A full tasks:create task (the schema is strict); companyId may be left for the layer to fill. */
export function taskInput(title: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { title, description: '', repoId: null, status: 'todo', priority: 0, source: 'agent', sourceUrl: null, externalId: null, assigneeProfileId: null, parentId: null, dependencyIds: [], ...extra }
}

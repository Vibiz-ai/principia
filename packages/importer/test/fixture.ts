/**
 * A made-up hive.db with v1's schema (the tables the importer reads, as v1 creates them). No real data.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const V1_SCHEMA = `
CREATE TABLE repos (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, added_at TEXT NOT NULL);
CREATE TABLE profiles (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  adapter TEXT NOT NULL CHECK (adapter IN ('claude','codex','cursor','gemini','shell')),
  model TEXT, extra_args_json TEXT NOT NULL DEFAULT '[]',
  permission_mode TEXT NOT NULL DEFAULT 'bypass' CHECK (permission_mode IN ('default','bypass')),
  secret_names_json TEXT NOT NULL DEFAULT '["*"]', use_api_key_auth INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE workflows (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  inputs_json TEXT NOT NULL DEFAULT '[]', nodes_json TEXT NOT NULL DEFAULT '[]', seed_key TEXT UNIQUE,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  origin_json TEXT, worktree_json TEXT, slack_tools INTEGER, slack_agent_permissions TEXT, company_id TEXT, department_id TEXT);
CREATE TABLE schedules (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, target_json TEXT NOT NULL, when_json TEXT NOT NULL, preset_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 1, last_fire_at TEXT, last_run_id TEXT, next_fire_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, skip_slot_at TEXT, company_id TEXT, department_id TEXT);
CREATE TABLE company_passports (id TEXT PRIMARY KEY, data TEXT NOT NULL, slug TEXT, color TEXT, sort_order INTEGER, system TEXT, archived_at TEXT, vault_path TEXT);
CREATE TABLE company_repos (repo_id TEXT PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE, company_id TEXT NOT NULL REFERENCES company_passports(id));
CREATE TABLE company_secrets (
  company_id TEXT NOT NULL REFERENCES company_passports(id), name TEXT NOT NULL, label TEXT,
  cipher BLOB NOT NULL, masked TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (company_id, name));
CREATE TABLE secrets (name TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '', cipher BLOB NOT NULL, masked TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_used_at TEXT);
CREATE TABLE company_agents (
  id TEXT PRIMARY KEY, company_id TEXT NOT NULL, department_id TEXT, kind TEXT NOT NULL, ref_id TEXT NOT NULL,
  name TEXT NOT NULL, archived_at TEXT, paused_at TEXT, created_at TEXT, updated_at TEXT, data TEXT NOT NULL DEFAULT '{}');
`

/** Values that must never show up in any importer output. */
export const SECRET_VALUE = 'sk-live-SUPERSECRET-0000'
export const SECRET_MASK = 'sk-…0000'

const T = '2026-01-01T00:00:00.000Z'
const j = (v: unknown): string => JSON.stringify(v)

export interface Fixture {
  path: string
  dir: string
  /** a writable handle, standing in for v1 itself (tests use it to play v1's CLI) */
  v1Write(sql: string, ...params: (string | number | null)[]): void
  cleanup(): void
}

export function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'principia-importer-'))
  const path = join(dir, 'hive.db')
  const db = new DatabaseSync(path)
  db.exec(V1_SCHEMA)
  const ins = (sql: string, ...p: (string | number | null | Uint8Array)[]): void => {
    db.prepare(sql).run(...p)
  }

  ins(`INSERT INTO profiles (id,name,adapter,model,created_at,updated_at) VALUES ('pf_claude','Claude','claude','opus',?,?)`, T, T)
  ins(`INSERT INTO profiles (id,name,adapter,model,created_at,updated_at) VALUES ('pf_codex','Codex','codex',NULL,?,?)`, T, T)
  ins(`INSERT INTO profiles (id,name,adapter,model,created_at,updated_at) VALUES ('pf_cursor','Cursor','cursor',NULL,?,?)`, T, T)

  ins(`INSERT INTO repos VALUES ('rp_shop','shop','/Users/me/Projects/shop',?)`, T)
  ins(`INSERT INTO repos VALUES ('rp_blog','blog','/Users/me/Projects/blog',?)`, T)
  ins(`INSERT INTO repos VALUES ('rp_api','api','/Users/me/Projects/api',?)`, T)
  ins(`INSERT INTO repos VALUES ('rp_web','web','/Users/me/Projects/web',?)`, T)
  ins(`INSERT INTO repos VALUES ('rp_loose','loose','/Users/me/Projects/loose',?)`, T)
  ins(`INSERT INTO repos VALUES ('rp_unused','unused','/Users/me/Projects/unused',?)`, T)

  ins(`INSERT INTO company_passports (id,data,slug,sort_order,system) VALUES ('co_personal',?, 'personal',0,'personal')`, j({ name: 'Personal' }))
  ins(`INSERT INTO company_passports (id,data,slug,sort_order) VALUES ('co_shop',?, 'shop-co',1)`, j({ name: 'Shop Co', mission: 'sell' }))
  ins(`INSERT INTO company_passports (id,data,slug,sort_order) VALUES ('co_multi',?, NULL,2)`, j({ name: 'Multi Repo Inc' }))
  ins(`INSERT INTO company_passports (id,data,slug,sort_order,archived_at) VALUES ('co_old',?, 'old',3,?)`, j({ name: 'Old' }), T)
  ins(`INSERT INTO company_repos VALUES ('rp_shop','co_shop')`)
  ins(`INSERT INTO company_repos VALUES ('rp_api','co_multi')`)
  ins(`INSERT INTO company_repos VALUES ('rp_web','co_multi')`)
  ins(`INSERT INTO company_repos VALUES ('rp_blog','co_old')`)

  const secret = new TextEncoder().encode(SECRET_VALUE)
  ins(`INSERT INTO company_secrets VALUES ('co_shop','STRIPE_KEY','Stripe',?,?,?,?)`, secret, SECRET_MASK, T, T)
  ins(`INSERT INTO company_secrets VALUES ('co_old','OLD_KEY','',?,?,?,?)`, secret, SECRET_MASK, T, T)
  ins(`INSERT INTO secrets (name,label,cipher,masked,created_at,updated_at) VALUES ('OPENAI_API_KEY','OpenAI',?,?,?,?)`, secret, SECRET_MASK, T, T)

  ins(
    `INSERT INTO company_agents (id,company_id,kind,ref_id,name,created_at,data) VALUES ('agt_seller','co_shop','profile','pf_claude','Seller',?,?)`,
    T,
    j({ instructions: 'Keep the shop catalog tidy.', persona: { name: 'Sam', personality: 'calm', bio: 'sells things' }, autonomy: 'manual', mode: 'headless', defaultRepoId: null, limits: { runMinutes: 45, autoWakesPerHour: 2 } }),
  )
  ins(`INSERT INTO company_agents (id,company_id,kind,ref_id,name,created_at,archived_at,data) VALUES ('agt_gone','co_shop','profile','pf_claude','Gone',?,?,'{}')`, T, T)

  // workflows
  ins(
    `INSERT INTO workflows (id,name,description,inputs_json,nodes_json,created_at,updated_at,company_id) VALUES ('wf_report','Daily report','Writes the report.',?,?,?,?,'co_shop')`,
    j([{ name: 'topic', label: 'Topic', default: 'sales' }, { name: 'repo', label: 'Repo', type: 'repo' }]),
    j([
      { id: 'notify', type: 'notify', label: 'Tell me', after: ['write'], cwd: null, timeoutMin: 1, title: 'Report ready', message: '{{write.output}}' },
      { id: 'fetch', type: 'shell', label: 'Fetch data', after: [], cwd: '{{inputs.repo}}', timeoutMin: 5, command: 'npm run fetch -- {{inputs.topic}}' },
      { id: 'write', type: 'agent', label: 'Write', after: ['fetch'], cwd: 'rp_shop', timeoutMin: 30, profileId: 'pf_claude', prompt: 'WRITE-PROMPT about {{inputs.topic}} using {{fetch.output}}' },
    ]),
    T,
    T,
  )
  ins(
    `INSERT INTO workflows (id,name,inputs_json,nodes_json,created_at,updated_at) VALUES ('wf_room','Debate','[]',?,?,?)`,
    j([{ id: 'talk', type: 'room', label: 'Talk', after: [], cwd: 'rp_shop', timeoutMin: 20, participants: [{ profileId: 'pf_claude', label: 'Builder' }, { profileId: 'pf_codex', label: 'Skeptic' }], topic: 'ROOM-TOPIC', rounds: 2, final: 'summary' }]),
    T,
    T,
  )
  ins(`INSERT INTO workflows (id,name,inputs_json,nodes_json,created_at,updated_at) VALUES ('wf_idle','Never scheduled','[]','[]',?,?)`, T, T)

  const sched = (id: string, name: string, target: unknown, when: unknown, enabled: number, company: string | null, next: string | null = null, last: string | null = null): void =>
    ins(`INSERT INTO schedules (id,name,target_json,when_json,enabled,last_fire_at,next_fire_at,created_at,updated_at,company_id) VALUES (?,?,?,?,?,?,?,?,?,?)`, id, name, j(target), j(when), enabled, last, next, T, T, company)

  sched('sc_prompt', 'Morning prompt', { kind: 'prompt', profileId: 'pf_claude', repoId: 'rp_shop', prompt: 'PROMPT-TEXT check orders', secretNames: ['STRIPE_KEY'] }, { kind: 'cron', cron: '0 9 * * 1-5', tz: 'Europe/Rome' }, 1, 'co_shop', '2026-03-02T08:00:00.000Z', '2026-02-27T08:00:00.000Z')
  sched('sc_report', 'Report', { kind: 'workflow', workflowId: 'wf_report', inputs: { repo: 'rp_shop' } }, { kind: 'cron', cron: '30 18 * * *', tz: 'America/Argentina/Buenos_Aires' }, 1, 'co_shop')
  sched('sc_room', 'Debate weekly', { kind: 'workflow', workflowId: 'wf_room', inputs: {} }, { kind: 'cron', cron: '0 10 * * 1', tz: 'Europe/Rome' }, 1, 'co_shop')
  sched('sc_cursor', 'Cursor job', { kind: 'prompt', profileId: 'pf_cursor', repoId: null, prompt: 'x' }, { kind: 'cron', cron: '0 * * * *', tz: 'Europe/Rome' }, 1, 'co_shop')
  sched('sc_off', 'Old job', { kind: 'prompt', profileId: 'pf_codex', repoId: null, prompt: 'y' }, { kind: 'cron', cron: '0 7 * * *', tz: 'Europe/Rome' }, 0, 'co_shop')
  sched('sc_once', 'Once', { kind: 'workflow', workflowId: 'wf_report', inputs: {} }, { kind: 'at', at: '2025-06-01T10:00:00.000Z' }, 0, 'co_shop')
  sched('sc_notz', 'No zone', { kind: 'prompt', profileId: 'pf_codex', repoId: 'rp_loose', prompt: 'z' }, { kind: 'cron', cron: '0 8 * * *' }, 1, null)
  sched('sc_task', 'Seat task', { kind: 'prompt', profileId: 'pf_claude', repoId: null, prompt: 'weekly review', mode: 'task', agentId: 'agt_seller' }, { kind: 'cron', cron: '0 11 * * 5', tz: 'Europe/Rome' }, 1, 'co_shop')
  sched('sc_badwf', 'Missing wf', { kind: 'workflow', workflowId: 'wf_nope', inputs: {} }, { kind: 'cron', cron: '0 12 * * *', tz: 'Europe/Rome' }, 1, 'co_multi')
  db.close()

  return {
    path,
    dir,
    v1Write(sql, ...params) {
      const w = new DatabaseSync(path)
      try {
        w.prepare(sql).run(...params)
      } finally {
        w.close()
      }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

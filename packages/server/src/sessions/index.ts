/**
 * Sessions (docs/SESSIONS.md): every Claude Code and Codex session the owner had, searchable, and continued as a
 * Principia agent.
 *
 *  - index: this server's own session files (machine 'server'), read incrementally in the background (only files
 *    whose mtime or size changed; rows of files gone are deleted), plus what other machines send (session.import).
 *    SQLite FTS5 over title and body (migration 7).
 *  - search: every word must match (a prefix query per word, each quoted so no input is FTS5 syntax), bm25 then
 *    recency; no query lists the newest.
 *  - continue: a server session resumes exactly (its id, `claude --resume` / `codex resume`); another machine's is
 *    handed to a new agent with its conversation in the prompt.
 */
import { existsSync } from 'node:fs'
import { type Agent, type AgentCli, type PermissionMode, PrincipiaError, type SessionDigest, type SessionHit, type SessionMessage } from '@principia/protocol'
import type { Agents } from '../agents.ts'
import type { Caller } from '../auth.ts'
import type { Core } from '../core.ts'
import type { Devices } from '../devices.ts'
import { isGitRepo } from '../git.ts'
import type { Projects } from '../projects.ts'
import { iso } from '../util.ts'
import { listSessionFiles, normalizeRepo, parseSessionFile, repoOf, type SessionFile } from './parse.ts'

/** the machine name of this server's own sessions (reserved: no import may use it) */
export const SERVER_MACHINE = 'server'
/** the text kept searchable per session (the newest is kept) */
const BODY_MAX_CHARS = 500_000
/** a no-query result's snippet: the last user message, clipped */
const LAST_USER_MAX_CHARS = 300
/** an imported session's conversation in a handoff prompt (the newest is kept) */
const HANDOFF_MAX_CHARS = 150_000
/** the prompt is one argv string: Linux refuses one over 128 KiB (MAX_ARG_STRLEN) */
const PROMPT_MAX_BYTES = 120_000
/** session.search re-reads the files at most this often */
const REFRESH_EVERY_MS = 60_000
/** at most this many words of a query are matched */
const QUERY_MAX_WORDS = 20

interface SessionRow {
  id: number
  key: string
  machine: string
  cli: AgentCli
  session_id: string
  path: string | null
  title: string
  cwd: string | null
  repo: string | null
  started_at: string | null
  updated_at: string
  turns: number
  last_user: string
  agent_id: string | null
  snippet?: string
}

export interface SessionsDeps {
  agents: Agents
  projects: Projects
  devices: Devices
}

/** Which project a session belongs to: by cwd (server sessions; the longest matching path wins), else by repo. */
interface Matcher {
  projectOf(r: Pick<SessionRow, 'machine' | 'cwd' | 'repo'>): string | null
  paths(projectId: string): string[]
  repo(projectId: string): string | null
}

const COLUMNS = `s.id, s.key, s.machine, s.cli, s.session_id, s.path, s.title, s.cwd, s.repo, s.started_at, s.updated_at, s.turns, s.last_user,
  (SELECT a.id FROM agents a WHERE s.machine = '${SERVER_MACHINE}' AND a.session_id = s.session_id AND a.cli = s.cli ORDER BY a.id DESC LIMIT 1) AS agent_id`

const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r))
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const isoOf = (t: string): string => new Date(Date.parse(t)).toISOString()
const under = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)

/** An FTS5 query for what the person typed: every word, quoted (so nothing in it is syntax), as a prefix. null: no words. */
export function ftsQuery(q: string): string | null {
  const words = q
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w))
    .slice(0, QUERY_MAX_WORDS)
  return words.length ? words.map((w) => `"${w.replace(/"/g, '""')}"*`).join(' ') : null
}

/** user and assistant text joined, the newest BODY_MAX_CHARS kept */
function bodyOf(messages: readonly SessionMessage[]): string {
  const parts: string[] = []
  let n = 0
  for (let i = messages.length - 1; i >= 0 && n < BODY_MAX_CHARS; i--) {
    parts.push(messages[i]!.text)
    n += messages[i]!.text.length + 1
  }
  const body = parts.reverse().join('\n')
  return body.length > BODY_MAX_CHARS ? body.slice(-BODY_MAX_CHARS) : body
}

const lastUserOf = (messages: readonly SessionMessage[]): string => clip((messages.findLast((m) => m.role === 'user')?.text ?? '').replace(/\s+/g, ' ').trim(), LAST_USER_MAX_CHARS)

/**
 * The prompt that hands another machine's session to a new agent: the person's prompt, then the conversation so far,
 * clipped from the oldest end (HANDOFF_MAX_CHARS, and the whole prompt within one argv string).
 */
export function handoffPrompt(prompt: string, s: { cli: string; machine: string; title: string; cwd: string | null }, messages: readonly SessionMessage[]): string {
  const head = `${prompt}\n\n---\nContext: this continues a ${s.cli} session from ${s.machine} ("${s.title}", ${s.cwd ?? 'folder unknown'}). The conversation so far (user and assistant messages, oldest first, tools left out):\n\n`
  const budget = PROMPT_MAX_BYTES - Buffer.byteLength(head) - 64
  let chars = 0
  let bytes = 0
  const kept: string[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    const block = `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`
    const b = Buffer.byteLength(block) + 2
    if (chars + block.length + 2 > HANDOFF_MAX_CHARS || bytes + b > budget) {
      // the newest message alone is over the budget: its end is kept (3 bytes a UTF-16 unit at most)
      if (!kept.length && budget > 300) kept.push(`…${block.slice(-Math.min(HANDOFF_MAX_CHARS, Math.floor(budget / 3)))}`)
      break
    }
    kept.push(block)
    chars += block.length + 2
    bytes += b
  }
  const dropped = kept.length < messages.length || kept[0]?.startsWith('…') === true
  return `${head}${dropped ? '[older messages left out]\n\n' : ''}${kept.reverse().join('\n\n')}`
}

export class Sessions {
  private readonly core: Core
  private readonly d: SessionsDeps
  private running: Promise<void> | null = null
  private stopped = false
  private firstPassDone = false
  private lastPassAt: number | null = null
  private lastStartAt = 0

  constructor(core: Core, deps: SessionsDeps) {
    this.core = core
    this.d = deps
  }

  /** The first index pass, in the background (principiad does not wait for it). */
  start(): void {
    if (this.core.config.indexSessions) void this.index()
  }

  stop(): void {
    this.stopped = true
  }

  /** true until the first full pass over the server's session files is done */
  get indexing(): boolean {
    return this.core.config.indexSessions && !this.firstPassDone && !this.stopped
  }

  // ---- index ---------------------------------------------------------------------------------------------------

  /** One pass over the server's session files (after the one running, if any). Never throws. */
  async index(): Promise<void> {
    while (this.running) await this.running
    if (this.stopped) return
    this.lastStartAt = this.core.clock.now()
    this.running = this.pass()
      .then(() => {
        this.firstPassDone = true
        this.lastPassAt = this.core.clock.now()
      })
      .catch((e: unknown) => this.core.log.error('session index pass failed', { error: e }))
      .finally(() => {
        this.running = null
      })
    return this.running
  }

  private async pass(): Promise<void> {
    const { db, config } = this.core
    const files = await listSessionFiles({ claudeProjectsDir: config.claudeProjectsDir, codexHome: config.codexHome })
    if (this.stopped) return
    const known = new Map(db.all<{ path: string; mtime_ms: number; size: number }>('SELECT path, mtime_ms, size FROM session_files').map((r) => [r.path, r]))
    const seen = new Set<string>()
    for (const f of files) {
      seen.add(f.path)
      const k = known.get(f.path)
      if (k && Number(k.mtime_ms) === f.mtimeMs && Number(k.size) === f.size) continue
      // one file at a time, yielding in between: principiad answers other calls meanwhile
      await yieldNow()
      if (this.stopped) return
      try {
        await this.indexFile(f)
      } catch (e) {
        this.core.log.warn('could not index a session file', { path: f.path, error: e })
      }
      if (this.stopped) return
    }
    for (const path of known.keys()) if (!seen.has(path)) this.forget(path)
  }

  private async indexFile(f: SessionFile): Promise<void> {
    const s = await parseSessionFile(f)
    const repo = s ? await repoOf(s.cwd) : null
    if (this.stopped) return
    const { db } = this.core
    db.tx(() => {
      const prev = db.get<{ key: string | null }>('SELECT key FROM session_files WHERE path = :path', { path: f.path })?.key ?? null
      const key = s ? `${SERVER_MACHINE}:${s.cli}:${s.sessionId}` : null
      if (s && key) {
        const holder = db.get<{ path: string | null; mtime_ms: number | null }>('SELECT path, mtime_ms FROM sessions WHERE key = :key', { key })
        // another file holds this session (a transcript copied for session.continue): the newest file wins
        const other = holder?.path && holder.path !== f.path && Number(holder.mtime_ms) > f.mtimeMs && existsSync(holder.path)
        if (!other) {
          this.upsert({
            key,
            machine: SERVER_MACHINE,
            cli: s.cli,
            sessionId: s.sessionId,
            path: f.path,
            mtimeMs: f.mtimeMs,
            size: f.size,
            title: s.title,
            cwd: s.cwd,
            repo,
            startedAt: s.startedAt,
            updatedAt: s.updatedAt ?? s.startedAt ?? iso(f.mtimeMs),
            messages: s.messages,
          })
        }
      }
      if (prev && prev !== key) this.drop(prev, f.path)
      db.run(
        `INSERT INTO session_files(path, mtime_ms, size, key) VALUES (:path, :mtime, :size, :key)
         ON CONFLICT(path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size = excluded.size, key = excluded.key`,
        { path: f.path, mtime: f.mtimeMs, size: f.size, key },
      )
    })
  }

  /** a session file is gone: its row goes (another copy of the session, if any, is read again on the next pass) */
  private forget(path: string): void {
    const { db } = this.core
    db.tx(() => {
      const key = db.get<{ key: string | null }>('SELECT key FROM session_files WHERE path = :path', { path })?.key ?? null
      db.run('DELETE FROM session_files WHERE path = :path', { path })
      if (key) this.drop(key, path)
    })
  }

  private drop(key: string, path: string): void {
    const { db } = this.core
    if (db.run('DELETE FROM sessions WHERE key = :key AND path = :path', { key, path }).changes) {
      db.run('UPDATE session_files SET mtime_ms = -1 WHERE key = :key', { key })
    }
  }

  private upsert(s: {
    key: string
    machine: string
    cli: AgentCli
    sessionId: string
    path: string | null
    mtimeMs: number | null
    size: number | null
    title: string
    cwd: string | null
    repo: string | null
    startedAt: string | null
    updatedAt: string
    messages: readonly SessionMessage[]
  }): void {
    this.core.db.run(
      `INSERT INTO sessions(key, machine, cli, session_id, path, mtime_ms, size, title, cwd, repo, started_at, updated_at, turns, last_user, body)
       VALUES (:key, :machine, :cli, :sessionId, :path, :mtimeMs, :size, :title, :cwd, :repo, :startedAt, :updatedAt, :turns, :lastUser, :body)
       ON CONFLICT(key) DO UPDATE SET path = excluded.path, mtime_ms = excluded.mtime_ms, size = excluded.size, title = excluded.title,
         cwd = excluded.cwd, repo = excluded.repo, started_at = excluded.started_at, updated_at = excluded.updated_at, turns = excluded.turns,
         last_user = excluded.last_user, body = excluded.body`,
      {
        key: s.key,
        machine: s.machine,
        cli: s.cli,
        sessionId: s.sessionId,
        path: s.path,
        mtimeMs: s.mtimeMs,
        size: s.size,
        title: s.title,
        cwd: s.cwd,
        repo: s.repo,
        startedAt: s.startedAt,
        updatedAt: s.updatedAt,
        turns: s.messages.length,
        lastUser: lastUserOf(s.messages),
        body: bodyOf(s.messages),
      },
    )
  }

  // ---- reads ---------------------------------------------------------------------------------------------------

  private async matcher(): Promise<Matcher> {
    const projects = this.d.projects.list(false)
    const paths: { path: string; projectId: string }[] = projects.map((p) => ({ path: p.repoPath, projectId: p.id }))
    for (const w of this.core.db.all<{ path: string; project_id: string }>(
      'SELECT w.path, w.project_id FROM worktrees w JOIN projects p ON p.id = w.project_id WHERE p.archived_at IS NULL',
    )) {
      paths.push({ path: w.path, projectId: w.project_id })
    }
    paths.sort((a, b) => b.path.length - a.path.length)
    // a project added from a folder has no repoUrl: its checkout's origin stands in
    const repoList = await Promise.all(projects.map(async (p) => [p.id, normalizeRepo(p.repoUrl) ?? (await repoOf(p.repoPath))] as const))
    const repoOfProject = new Map(repoList)
    const byRepo = new Map<string, string>()
    for (const [id, r] of repoList) if (r && !byRepo.has(r)) byRepo.set(r, id)
    return {
      projectOf: (r) => {
        if (r.machine === SERVER_MACHINE && r.cwd) {
          const hit = paths.find((p) => under(r.cwd!, p.path))
          if (hit) return hit.projectId
        }
        return r.repo ? (byRepo.get(r.repo) ?? null) : null
      },
      paths: (id) => paths.filter((p) => p.projectId === id).map((p) => p.path),
      repo: (id) => repoOfProject.get(id) ?? null,
    }
  }

  private hit(r: SessionRow, m: Matcher): SessionHit {
    return {
      key: r.key,
      machine: r.machine,
      cli: r.cli,
      sessionId: r.session_id,
      title: r.title,
      cwd: r.cwd,
      repo: r.repo,
      projectId: m.projectOf(r),
      agentId: r.agent_id,
      startedAt: r.started_at,
      updatedAt: r.updated_at,
      turns: Number(r.turns),
      snippet: r.snippet ?? r.last_user,
      resumable: r.machine === SERVER_MACHINE && r.path !== null,
    }
  }

  private row(key: string): SessionRow {
    const r = this.core.db.get<SessionRow>(`SELECT ${COLUMNS} FROM sessions s WHERE s.key = :key`, { key })
    if (!r) throw new PrincipiaError('not_found', `no session ${key}`)
    return r
  }

  async search(a: { query: string; cli?: AgentCli | undefined; machine?: string | undefined; projectId?: string | undefined; limit: number }): Promise<{ items: SessionHit[]; indexing: boolean }> {
    if (this.core.config.indexSessions && !this.running && this.core.clock.now() - this.lastStartAt >= REFRESH_EVERY_MS) void this.index()
    const m = await this.matcher()
    const match = ftsQuery(a.query)
    const params: Record<string, string | number | null> = { cli: a.cli ?? null, machine: a.machine ?? null, limit: a.projectId ? a.limit * 2 : a.limit }
    let filter = 'AND (:cli IS NULL OR s.cli = :cli) AND (:machine IS NULL OR s.machine = :machine)'
    if (a.projectId) {
      // roughly in SQL (cwd under one of its paths, or its repo), exactly below (another project's path may be longer)
      filter += ` AND ((s.machine = '${SERVER_MACHINE}' AND EXISTS (SELECT 1 FROM json_each(:paths) p WHERE s.cwd = p.value OR substr(s.cwd, 1, length(p.value) + 1) = p.value || '/'))
        OR (:repo IS NOT NULL AND s.repo = :repo))`
      params.paths = JSON.stringify(m.paths(a.projectId))
      params.repo = m.repo(a.projectId)
    }
    const rows = match
      ? this.core.db.all<SessionRow>(
          `SELECT ${COLUMNS}, snippet(sessions_fts, -1, '[[', ']]', '…', 24) AS snippet
           FROM sessions_fts JOIN sessions s ON s.id = sessions_fts.rowid
           WHERE sessions_fts MATCH :match ${filter}
           ORDER BY bm25(sessions_fts, 2.0, 1.0), s.updated_at DESC LIMIT :limit`,
          { ...params, match },
        )
      : this.core.db.all<SessionRow>(`SELECT ${COLUMNS} FROM sessions s WHERE 1 ${filter} ORDER BY s.updated_at DESC LIMIT :limit`, params)
    const items = rows.map((r) => this.hit(r, m)).filter((h) => !a.projectId || h.projectId === a.projectId)
    return { items: items.slice(0, a.limit), indexing: this.indexing }
  }

  /** the session's messages: a server session's from its file, another machine's from what it sent */
  private async messagesOf(r: SessionRow, limit: number): Promise<{ messages: SessionMessage[]; total: number }> {
    if (r.machine === SERVER_MACHINE) {
      const parsed = r.path && existsSync(r.path) ? await parseSessionFile({ cli: r.cli, path: r.path }) : null
      if (!parsed) throw new PrincipiaError('not_found', 'the session file is gone', { hint: 'it was deleted on the server' })
      return { messages: parsed.messages.slice(-limit), total: parsed.messages.length }
    }
    const { db } = this.core
    const total = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM session_messages WHERE key = :key', { key: r.key })?.n ?? 0)
    const messages = db
      .all<{ role: 'user' | 'assistant'; text: string; at: string | null }>('SELECT role, text, at FROM session_messages WHERE key = :key ORDER BY seq DESC LIMIT :limit', { key: r.key, limit })
      .reverse()
      .map((x) => ({ role: x.role, text: x.text, at: x.at }))
    return { messages, total }
  }

  async get(key: string, limit: number): Promise<{ session: SessionHit; messages: SessionMessage[]; truncated: boolean }> {
    const r = this.row(key)
    const { messages, total } = await this.messagesOf(r, limit)
    return { session: this.hit(r, await this.matcher()), messages, truncated: total > messages.length }
  }

  machines(): { items: { machine: string; sessions: number; lastSyncAt: string | null }[] } {
    const { db } = this.core
    const counts = new Map(db.all<{ machine: string; n: number }>('SELECT machine, COUNT(*) AS n FROM sessions GROUP BY machine').map((r) => [r.machine, Number(r.n)]))
    const syncs = db.all<{ machine: string; last_sync_at: string }>('SELECT machine, last_sync_at FROM session_machines ORDER BY machine')
    const items = [{ machine: SERVER_MACHINE, sessions: counts.get(SERVER_MACHINE) ?? 0, lastSyncAt: this.lastPassAt === null ? null : iso(this.lastPassAt) }]
    for (const s of syncs) items.push({ machine: s.machine, sessions: counts.get(s.machine) ?? 0, lastSyncAt: s.last_sync_at })
    return { items }
  }

  // ---- imports from other machines -----------------------------------------------------------------------------

  /** the machine an import is for: as named, else the calling device's name */
  private machineOf(named: string | undefined, caller: Caller): string {
    let name = named?.trim()
    if (!name && caller.kind === 'owner' && caller.deviceId) {
      name = this.core.db.get<{ name: string }>('SELECT name FROM devices WHERE id = :id', { id: caller.deviceId })?.name.trim().slice(0, 80)
    }
    name ||= 'device'
    if (name.toLowerCase() === SERVER_MACHINE) throw new PrincipiaError('invalid_args', `"${SERVER_MACHINE}" names this server's own sessions`, { hint: 'give the machine another name' })
    return name
  }

  import(a: { machine?: string | undefined; items: SessionDigest[] }, caller: Caller): { imported: number } {
    const machine = this.machineOf(a.machine, caller)
    const { db, clock } = this.core
    db.tx(() => {
      for (const d of a.items) {
        const key = `${machine}:${d.cli}:${d.sessionId}`
        this.upsert({
          key,
          machine,
          cli: d.cli,
          sessionId: d.sessionId,
          path: null,
          mtimeMs: null,
          size: null,
          title: d.title,
          cwd: d.cwd,
          // sent normalized ("github.com/owner/repo"); a raw remote is normalized here
          repo: d.repo ? (normalizeRepo(d.repo) ?? d.repo.trim().toLowerCase()) : null,
          startedAt: d.startedAt ? isoOf(d.startedAt) : null,
          updatedAt: isoOf(d.updatedAt),
          messages: d.messages,
        })
        db.run('DELETE FROM session_messages WHERE key = :key', { key })
        d.messages.forEach((m, seq) => db.run('INSERT INTO session_messages(key, seq, role, text, at) VALUES (:key, :seq, :role, :text, :at)', { key, seq, role: m.role, text: m.text, at: m.at }))
      }
      db.run('INSERT INTO session_machines(machine, last_sync_at) VALUES (:machine, :now) ON CONFLICT(machine) DO UPDATE SET last_sync_at = excluded.last_sync_at', {
        machine,
        now: iso(clock.now()),
      })
    })
    return { imported: a.items.length }
  }

  importState(a: { machine?: string | undefined }, caller: Caller): { machine: string; items: Record<string, string> } {
    const machine = this.machineOf(a.machine, caller)
    const items: Record<string, string> = {}
    for (const r of this.core.db.all<{ session_id: string; updated_at: string }>('SELECT session_id, updated_at FROM sessions WHERE machine = :machine', { machine })) {
      items[r.session_id] = r.updated_at
    }
    return { machine, items }
  }

  // ---- continue ------------------------------------------------------------------------------------------------

  async continue(a: { key: string; prompt: string; projectId?: string | undefined; permissionMode?: PermissionMode | undefined }, caller: Caller): Promise<Agent> {
    const r = this.row(a.key)
    if (r.agent_id) {
      const live = this.core.db.get<{ name: string }>(
        `SELECT name FROM agents WHERE id = :id AND (proc_id IS NOT NULL OR state NOT IN ('done','failed','interrupted') OR resume_pending = 1)`,
        { id: r.agent_id },
      )
      if (live) throw new PrincipiaError('conflict', `this session is running as agent ${live.name}`, { hint: `it is running as agent ${r.agent_id}: open it`, details: { agentId: r.agent_id } })
    }
    const projectId = a.projectId ?? (await this.matcher()).projectOf(r)
    if (!projectId) throw new PrincipiaError('invalid_args', 'no project matches this session', { hint: 'give projectId: the project to continue it in' })
    const project = this.d.projects.assertActive(projectId)
    const base = {
      projectId,
      name: clip(r.title.replace(/\s+/g, ' ').trim(), 60) || undefined,
      cli: r.cli,
      permissionMode: a.permissionMode,
      origin: { kind: 'owner' as const, deviceId: caller.kind === 'owner' ? caller.deviceId : null },
      trigger: 'manual' as const,
    }
    const fresh = async (): Promise<'new' | 'main'> => ((await isGitRepo(project.repoPath)) ? 'new' : 'main')

    if (r.machine === SERVER_MACHINE) {
      if (!r.path || !existsSync(r.path)) throw new PrincipiaError('not_found', 'the session file is gone', { hint: 'it was deleted on the server' })
      // where it ran: the main checkout, or that worktree when it is still there and free; else a new worktree
      let worktree: string
      if (r.cwd === project.repoPath) worktree = 'main'
      else {
        const wt = this.core.db.get<{ id: string }>(
          `SELECT w.id FROM worktrees w WHERE w.project_id = :p AND w.path = :cwd AND w.removed_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM agents x WHERE x.worktree_id = w.id AND (x.state NOT IN ('done','failed','interrupted') OR x.resume_pending = 1))`,
          { p: projectId, cwd: r.cwd ?? '' },
        )
        worktree = wt?.id ?? (await fresh())
      }
      return this.d.agents.launch({ ...base, prompt: a.prompt, worktree, resume: { sessionId: r.session_id, transcript: r.cli === 'claude' ? r.path : null } })
    }

    const { messages } = await this.messagesOf(r, Number.MAX_SAFE_INTEGER)
    return this.d.agents.launch({ ...base, prompt: handoffPrompt(a.prompt, r, messages), worktree: await fresh() })
  }
}

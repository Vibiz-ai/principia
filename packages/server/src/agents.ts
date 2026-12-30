/**
 * The agent supervisor. An agent is a real `claude` / `codex` CLI in a PTY owned by the session daemon, bound to a
 * project and (usually) its own worktree. State comes only from hooks (stateFromHook) plus process exit and limits.
 *
 *  - launch: worktree + port, a generated Claude Code settings file whose hooks call `principia hook`, the project's
 *    env (never for sandboxed agents), the agent's token; spawned through the daemon with a memory cap.
 *  - restart safety: the daemon keeps the PTYs; principiad re-attaches on start and cuts its terminal log back to
 *    the daemon's mark so nothing is lost or doubled. Processes gone after a reboot are resumed (claude --resume)
 *    with a note when they were mid-task.
 *  - limits: wall time, stuck detector (inbox item, then stop at twice the time), daily budget.
 *  - messages: delivered into the terminal when the agent is idle, queued while it is busy.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync, truncateSync, appendFileSync, writeFileSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import {
  DEFAULT_MEMORY_MB,
  type Agent,
  type AgentCli,
  AgentLimits,
  type AgentState,
  AGENT_ENV,
  CLAUDE_HOOK_NAMES,
  type daemon,
  type HookReply,
  type HookRequest,
  newId,
  type Origin,
  PERMISSION_HOOK_WAIT_S,
  type PermissionMode,
  PrincipiaError,
  type Run,
  type StateReason,
  stateFromHook,
  TERMINAL_AGENT_STATES,
  type LiveMessage,
  type TranscriptItem,
  splitImages,
} from '@principia/protocol'
import { closingQuestion } from './question.ts'
import { type AccountProblem, DEFAULT_USAGE_RETRY_MS, detectAccountProblem, stripAnsi } from './account.ts'
import type { Approvals } from './approvals.ts'
import type { Connectors } from './connectors.ts'
import type { Core } from './core.ts'
import type { DaemonClient } from './daemon/types.ts'
import type { Inbox } from './inbox.ts'
import type { Projects } from './projects.ts'
import type { Queue } from './queue.ts'
import { ensureClaudeTrust } from './claude-trust.ts'
import { toAgent as rowToAgent, toRun } from './rows.ts'
import { type SubagentList, type SubagentOwner, Subagents } from './subagents.ts'
import { decodeCursor, encodeCursor, iso, json, KeyedMutex, randomToken, sha256Hex } from './util.ts'
import type { Worktrees } from './worktrees.ts'

export interface LaunchSpec {
  projectId: string
  prompt: string
  name?: string | undefined
  cli: AgentCli
  model?: string | null | undefined
  /** Claude Code --permission-mode; undefined: the server default (config.permissionMode) */
  permissionMode?: PermissionMode | null | undefined
  worktree: 'new' | 'main' | string
  limits?: Partial<AgentLimits> | undefined
  parentId?: string | null
  origin: Origin
  sandboxed?: boolean
  trigger: Run['trigger']
  /** the chat's picture (routines pass theirs) */
  avatar?: string | null
  /** a queued run this launch starts (routines); otherwise a new run is made */
  runId?: string
  /**
   * sandboxed agents (People): builds the exact process (bwrap around the CLI) from the agent's env; the CLI args
   * (hooks settings, session id, prompt) are appended. Kept in memory only: a sandboxed agent is never resumed
   * outside its sandbox.
   */
  sandboxSpawn?: (agentEnv: Record<string, string>) => { file: string; args: string[]; cwd: string; env: Record<string, string> }
  /**
   * continue an existing CLI session (session.continue): the agent takes its id and starts with `claude --resume` /
   * `codex resume`, the prompt as its next message. transcript: the Claude Code session file, copied under the new
   * cwd's folder when it is not there (Claude Code finds a session by its cwd).
   */
  resume?: { sessionId: string; transcript?: string | null } | undefined
}

export interface AgentDeps {
  daemon: DaemonClient
  projects: Projects
  worktrees: Worktrees
  inbox: Inbox
  approvals: Approvals
  queue: Queue
  connectors: Pick<Connectors, 'ready'>
  diskUsedPct: (path: string) => number
}

/** where Claude Code writes its transcripts: a hook's transcript_path must be a session file under it */
export interface TranscriptRoots {
  claudeProjectsDir: string
}

/** States that mean "the turn is still going": a process gone in one of these was interrupted mid-task. */
/** Starting subagents, and the copy of the code they work in: never a question to the owner, as in Claude Code's own terminal. */
const NEVER_ASKED = new Set(['Agent', 'Task', 'EnterWorktree'])
const MID_TASK: readonly AgentState[] = ['busy', 'compacting', 'needs_permission']
/** States that count as working time for the wall-time limit (idle and waiting for the owner do not) */
const WORKING: readonly AgentState[] = ['busy', 'compacting']
/** queued messages typed in at once at most (the daemon drops a connection whose line is over its MAX_LINE) */
const DELIVER_MAX_CHARS = 256 * 1024
const isTerminal = (s: AgentState): boolean => TERMINAL_AGENT_STATES.includes(s)
/** Claude Code's notice a minute after a turn ended: it waits, it does not ask */
const IDLE_NOTICE = /^Claude (Code )?is waiting for your input\.?$/i
/** Does this change bring a chat the owner marked done back on the lists? Work and questions do; idling or ending does not. */
function isNews(before: Agent, state: AgentState, reason: StateReason | null, detail: string | null): boolean {
  if (WORKING.includes(state) || state === 'needs_permission') return true
  if (state === 'failed') return before.state !== 'failed' && reason !== 'stopped'
  if (state !== 'needs_input' || IDLE_NOTICE.test(detail?.trim() ?? '')) return false
  // the notice a minute later repeats the question the turn ended with
  return before.stateDetail !== detail || (before.state !== 'needs_input' && before.state !== 'idle')
}
const LOG_MARK_EVERY_MS = 1000
const TRANSCRIPT_READ_MAX = 4 * 1024 * 1024
const TRANSCRIPT_TEXT_MAX = 8000
const TRANSCRIPT_POLL_MS = 700
const SUBAGENT_POLL_MS = 3000
/** after a hook an agent's subagents are looked at this long: one may just be starting */
const SUBAGENT_WATCH_MS = 10_000
/** a reply still being written is sent whole each time: capped */
const LIVE_TEXT_MAX = 32_000
const LIVE_PARTS_MAX = 4_000
/** a transcript line longer than this (a huge file an agent read) is skipped */
const TRANSCRIPT_LINE_MAX = 32 * 1024 * 1024

interface ProcLog {
  agentId: string
  path: string
  /** ring offset up to which the log holds output */
  offset: number
  markTimer: NodeJS.Timeout | null
}

/** what every Claude agent is told about how its owner reaches it */
export const CHAT_NOTE =
  'The owner talks to you through a chat on their phone, not this terminal: to ask them something, write the question (with the options, if any) in your reply and end your turn; their answer comes as the next message. If you need an app you have no tools for (Linear, Notion…), tell them to add it in Principia under Connections; chats started after that have it.'

export class Agents {
  private readonly core: Core
  private readonly d: AgentDeps
  private readonly locks = new KeyedMutex()
  private logs = new Map<string, ProcLog>()
  private endedListeners = new Set<(a: Agent) => void>()
  private termListeners = new Set<(ev: { agentId: string; procId: string } & ({ e: 'data'; start: number; data: string } | { e: 'exit'; exit: daemon.ExitInfo })) => void>()
  private unsubs: (() => void)[] = []
  private sandboxSpawns = new Map<string, NonNullable<LaunchSpec['sandboxSpawn']>>()
  private resumedListeners = new Set<() => void>()
  private lastLogError = 0
  private liveListeners = new Set<(l: LiveMessage) => void>()
  /** the reply each agent is writing (the last one, until its next message) */
  private live = new Map<string, { messageId: string; afterSeq: number; parts: string[]; chars: number; final: boolean }>()
  /** transcripts whose last read ended inside a line, with the file's size then */
  private unfinished = new Map<string, number>()
  private transcriptTimer: NodeJS.Timeout | null = null
  private readonly subagents: Subagents
  /** agents a hook came from, until when their subagents are looked at though none runs */
  private subagentWatch = new Map<string, number>()
  private subagentTimer: NodeJS.Timeout | null = null
  private stopped = false

  constructor(core: Core, deps: AgentDeps) {
    this.core = core
    this.d = deps
    this.subagents = new Subagents({
      claudeProjectsDir: core.config.claudeProjectsDir,
      codexHome: core.config.codexHome,
      redact: (s) => core.redactor.string(s),
      now: () => core.clock.now(),
    })
  }

  // ---- lifecycle -----------------------------------------------------------------------------------------------

  /** Subscribes to the daemon and reconciles with what it runs (now, and after every daemon reconnect). */
  start(): void {
    // hooks alone leave gaps (the text between two tools, a reply written after its Stop hook): follow the files too
    this.transcriptTimer = setInterval(() => this.followTranscripts(), TRANSCRIPT_POLL_MS)
    this.transcriptTimer.unref()
    this.subagentTimer = setInterval(() => this.pollSubagents(), SUBAGENT_POLL_MS)
    this.subagentTimer.unref()
    void this.nameOldChats().catch((e) => this.core.log.warn('naming old chats failed', { error: e }))
    this.unsubs.push(this.d.daemon.onEvent((ev) => this.onDaemonEvent(ev)))
    this.unsubs.push(
      this.d.daemon.onConnect(() => {
        // a new connection starts with nothing attached on the daemon side: attach every live process again
        for (const l of this.logs.values()) if (l.markTimer) clearTimeout(l.markTimer)
        this.logs.clear()
        void this.reconcile().catch((e) => this.core.log.error('reconcile failed', { error: e }))
      }),
    )
    this.d.queue.onResume(() => {
      // the alerts that paused it are over; parked agents go first, then the run queue (onQueueResumed)
      this.d.inbox.resolveWhere({ kind: 'usage_limit' })
      this.d.inbox.resolveWhere({ kind: 'login_expired' })
      void this.resumeParked().finally(() => {
        for (const fn of this.resumedListeners) fn()
      })
    })
  }

  /** after the queue resumed and the agents parked by it were resumed (the run queue dispatches here) */
  onQueueResumed(fn: () => void): void {
    this.resumedListeners.add(fn)
  }

  stop(): void {
    this.stopped = true
    if (this.transcriptTimer) clearInterval(this.transcriptTimer)
    if (this.subagentTimer) clearInterval(this.subagentTimer)
    for (const u of this.unsubs) u()
    for (const l of this.logs.values()) if (l.markTimer) clearTimeout(l.markTimer)
    this.logs.clear()
  }

  onEnded(fn: (a: Agent) => void): void {
    this.endedListeners.add(fn)
  }

  onTerminal(fn: Parameters<Agents['termListeners']['add']>[0]): () => void {
    this.termListeners.add(fn)
    return () => this.termListeners.delete(fn)
  }

  onLive(fn: (l: LiveMessage) => void): () => void {
    this.liveListeners.add(fn)
    return () => this.liveListeners.delete(fn)
  }

  /** the replies being written now */
  liveNow(): LiveMessage[] {
    return [...this.live.keys()].map((id) => this.liveOf(id)!).filter((l) => !l.final && l.text)
  }

  private liveOf(agentId: string): LiveMessage | null {
    const l = this.live.get(agentId)
    // up to the first missing batch: text with a hole would never match the finished message
    let whole = 0
    while (l && l.parts[whole] !== undefined) whole++
    // redacted whole, not per batch: a secret may be cut across two
    return l ? { agentId, messageId: l.messageId, afterSeq: l.afterSeq, final: l.final, text: this.core.redactor.string(l.parts.slice(0, whole).join('')).slice(0, LIVE_TEXT_MAX) } : null
  }

  /** the message whose cost was added last, per agent */
  private readonly lastCost = new Map<string, { id: string; usd: number }>()

  private onMessageDisplay(agentId: string, p: { message_id: string; index: number; final: boolean; delta: string }): void {
    let l = this.live.get(agentId)
    if (l?.messageId !== p.message_id) {
      const r = this.core.db.get<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM transcript WHERE agent_id = :id AND role = 'user'`, { id: agentId })
      l = { messageId: p.message_id, afterSeq: r?.seq ?? -1, parts: [], chars: 0, final: false }
      this.live.set(agentId, l)
    }
    // by index: a batch sent twice does not repeat its text
    if (l.parts[p.index] === undefined && p.index < LIVE_PARTS_MAX && l.chars < LIVE_TEXT_MAX) {
      l.parts[p.index] = p.delta.slice(0, LIVE_TEXT_MAX)
      l.chars += p.delta.length
    }
    l.final ||= p.final
    const msg = this.liveOf(agentId)!
    if (!msg.text) return
    for (const fn of this.liveListeners) fn(msg)
  }

  private followTranscripts(): void {
    for (const { id } of this.core.db.all<{ id: string }>('SELECT id FROM agents WHERE proc_id IS NOT NULL AND transcript_path IS NOT NULL')) {
      try {
        this.ingestTranscript(id)
      } catch (e) {
        this.core.log.warn('reading a transcript failed', { agentId: id, error: e })
      }
    }
  }

  // ---- the CLI's own subagents ---------------------------------------------------------------------------------

  private toAgent(r: Record<string, unknown>): Agent {
    const a = rowToAgent(r)
    if (a.limits.memoryMaxMb === DEFAULT_MEMORY_MB) a.limits.memoryMaxMb = this.core.config.chatMemoryMb
    return { ...a, subagentsRunning: this.subagents.running(a.id) }
  }

  private subagentOwner(r: Record<string, unknown>): SubagentOwner {
    return {
      id: String(r.id),
      cli: String(r.cli) as AgentCli,
      sessionId: r.session_id ? String(r.session_id) : null,
      transcriptPath: r.transcript_path ? String(r.transcript_path) : null,
      cwd: String(r.cwd),
      sandboxed: Number(r.sandboxed) === 1,
      createdAt: Date.parse(String(r.created_at)),
      aliveSince: r.proc_id ? Date.parse(String(r.started_at)) : null,
    }
  }

  async listSubagents(agentId: string, limit: number): Promise<SubagentList> {
    const out = await this.subagents.list(this.subagentOwner(this.row(agentId)), limit)
    this.refreshSubagents(agentId)
    return out
  }

  /** Counts an agent's running subagents again and says so when the number changed. */
  private refreshSubagents(agentId: string): void {
    const before = this.subagents.running(agentId)
    try {
      this.subagents.refresh(this.subagentOwner(this.row(agentId)))
    } catch (e) {
      this.core.log.warn('reading subagents failed', { agentId, error: e })
    }
    if (this.subagents.running(agentId) !== before) this.core.bus.publish({ type: 'agent.updated', agent: this.get(agentId) })
  }

  /** the end of a subagent has no hook we can count on (and Codex has none at all): look while one may be running */
  private pollSubagents(): void {
    const now = Date.now()
    for (const [id, until] of this.subagentWatch) if (until < now) this.subagentWatch.delete(id)
    try {
      for (const r of this.core.db.all<{ id: string; cli: string; state: AgentState }>('SELECT id, cli, state FROM agents WHERE proc_id IS NOT NULL AND sandboxed = 0')) {
        if (this.subagents.running(r.id) > 0 || this.subagentWatch.has(r.id) || (r.cli === 'codex' && WORKING.includes(r.state))) this.refreshSubagents(r.id)
      }
    } catch (e) {
      this.core.log.warn('looking for subagents failed', { error: e })
    }
  }

  // ---- reads ---------------------------------------------------------------------------------------------------

  get(id: string): Agent {
    const r = this.core.db.get('SELECT * FROM agents WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no agent ${id}`)
    return this.toAgent(r)
  }

  /** Rename, or set / clear the picture. */
  update(id: string, p: { name?: string | undefined; avatar?: string | null | undefined }): Agent {
    this.get(id)
    const now = iso(this.core.clock.now())
    if (p.name !== undefined) this.core.db.run('UPDATE agents SET name = :name, auto_name = 0, updated_at = :now WHERE id = :id', { id, name: p.name, now })
    if (p.avatar !== undefined) this.core.db.run('UPDATE agents SET avatar = :avatar, updated_at = :now WHERE id = :id', { id, avatar: p.avatar, now })
    const out = this.get(id)
    this.core.bus.publish({ type: 'agent.updated', agent: out })
    return out
  }

  /** Claude Code's own title for the session, unless somebody named the chat. */
  private takeTitle(agentId: string, title: string): void {
    const name = this.core.redactor.string(title).replace(/\s+/g, ' ').trim().slice(0, 80)
    if (!name) return
    // updated_at stays: a better name is not news from the chat
    const { changes } = this.core.db.run('UPDATE agents SET name = :name WHERE id = :id AND auto_name = 1 AND name <> :name', { id: agentId, name })
    if (changes) this.core.bus.publish({ type: 'agent.updated', agent: this.get(agentId) })
  }

  /** Once per chat made before chats took titles: was its name only the start of its first message? Then it gets its title. */
  private async nameOldChats(): Promise<void> {
    const { db } = this.core
    const old = db.all<{ id: string; name: string; transcript_path: string | null; first: string | null }>(
      `SELECT id, name, transcript_path, (SELECT text FROM transcript WHERE agent_id = agents.id AND role = 'user' ORDER BY seq LIMIT 1) AS first
       FROM agents WHERE auto_name IS NULL ORDER BY updated_at DESC`,
    )
    for (const a of old) {
      const auto = a.first !== null && defaultName(a.first) === a.name
      let title: string | null = null
      try {
        if (auto && a.transcript_path && existsSync(a.transcript_path)) title = await lastTitle(a.transcript_path)
      } catch (e) {
        this.core.log.warn('reading a chat title failed', { agentId: a.id, error: e })
      }
      if (this.stopped) return
      // still NULL: not renamed while its file was read
      const { changes } = db.run('UPDATE agents SET auto_name = :auto WHERE id = :id AND auto_name IS NULL', { id: a.id, auto: auto ? 1 : 0 })
      if (changes && title) this.takeTitle(a.id, title)
    }
  }

  /** Pin to the top of the chat list (keeps the first pin time), or unpin. */
  pin(id: string, pinned: boolean): Agent {
    const before = this.get(id)
    if (Boolean(before.pinnedAt) === pinned) return before
    const now = iso(this.core.clock.now())
    this.core.db.run('UPDATE agents SET pinned_at = :at, updated_at = :now WHERE id = :id', { id, at: pinned ? now : null, now })
    const out = this.get(id)
    this.core.bus.publish({ type: 'agent.updated', agent: out })
    return out
  }

  /**
   * The owner is done with this chat: it leaves the lists, with what it asked for, until something new happens in it.
   * It is not stopped. An approval still has to be decided.
   */
  clear(id: string, cleared: boolean): Agent {
    const before = this.get(id)
    if (cleared) {
      if (this.core.db.get(`SELECT 1 FROM approvals WHERE agent_id = :id AND status = 'pending'`, { id })) {
        throw new PrincipiaError('conflict', 'this chat is waiting for an approval: allow or deny it first', { hint: 'use approval.decide' })
      }
      this.d.inbox.resolveWhere({ agentId: id })
    }
    if (Boolean(before.clearedAt) === cleared) return before
    // updated_at stays: clearing is not news from the chat
    this.core.db.run('UPDATE agents SET cleared_at = :at WHERE id = :id', { id, at: cleared ? iso(this.core.clock.now()) : null })
    const out = this.get(id)
    // brought back: what it still waits for is asked again
    if (!cleared && out.state === 'needs_input' && !this.d.inbox.hasOpen('needs_input', { agentId: id })) {
      this.d.inbox.create({ kind: 'needs_input', title: `${out.name} needs your input`, body: out.stateDetail ?? '', agentId: id })
    }
    this.core.bus.publish({ type: 'agent.updated', agent: out })
    return out
  }

  private row(id: string): Record<string, unknown> {
    const r = this.core.db.get('SELECT * FROM agents WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no agent ${id}`)
    return r
  }

  byToken(token: string): Agent | null {
    const r = this.core.db.get('SELECT * FROM agents WHERE token_hash = :h', { h: sha256Hex(token) })
    return r ? this.toAgent(r) : null
  }

  list(o: {
    projectId?: string | undefined
    states?: AgentState[] | undefined
    parentId?: string | undefined
    pinned?: boolean | undefined
    limit: number
    cursor?: string | undefined
  }): { items: Agent[]; next: string | null } {
    const rows = this.core.db.all(
      // without a project, chats of archived projects stay out of the way; naming the project still lists them
      `SELECT * FROM agents WHERE (:p IS NOT NULL OR project_id NOT IN (SELECT id FROM projects WHERE archived_at IS NOT NULL))
         AND (:p IS NULL OR project_id = :p) AND (:parent IS NULL OR parent_id = :parent)
         AND (:pinned IS NULL OR (pinned_at IS NOT NULL) = :pinned)
         AND (:states IS NULL OR state IN (SELECT value FROM json_each(:states))) AND (:after IS NULL OR id < :after)
       ORDER BY id DESC LIMIT :limit`,
      {
        p: o.projectId ?? null,
        parent: o.parentId ?? null,
        pinned: o.pinned === undefined ? null : o.pinned ? 1 : 0,
        states: o.states?.length ? JSON.stringify(o.states) : null,
        after: decodeCursor(o.cursor),
        limit: o.limit + 1,
      },
    )
    const items = rows.slice(0, o.limit).map((r) => this.toAgent(r))
    return { items, next: rows.length > o.limit ? encodeCursor(items.at(-1)!.id) : null }
  }

  read(agentId: string, after: number, limit: number): { items: TranscriptItem[]; lastSeq: number } {
    this.get(agentId)
    const items = this.core.db
      .all<{ seq: number; at: string; role: string; text: string; tool_name: string | null }>(
        'SELECT * FROM transcript WHERE agent_id = :agentId AND seq > :after ORDER BY seq LIMIT :limit',
        { agentId, after, limit },
      )
      .map((r) => ({ seq: Number(r.seq), at: r.at, role: r.role as TranscriptItem['role'], text: r.text, toolName: r.tool_name }))
    return { items, lastSeq: this.lastSeq(agentId) }
  }

  private lastSeq(agentId: string): number {
    return Number(this.core.db.get<{ s: number | null }>('SELECT MAX(seq) AS s FROM transcript WHERE agent_id = :agentId', { agentId })?.s ?? -1)
  }

  wait(agentId: string, until: AgentState[], timeoutS: number): Promise<{ agent: Agent; timedOut: boolean }> {
    const a = this.get(agentId)
    if (until.includes(a.state)) return Promise.resolve({ agent: a, timedOut: false })
    if (timeoutS <= 0) return Promise.resolve({ agent: a, timedOut: true })
    return new Promise((resolve) => {
      const unsub = this.core.bus.subscribe((ev) => {
        if (ev.body.type === 'agent.updated' && ev.body.agent.id === agentId && until.includes(ev.body.agent.state)) {
          clearTimeout(timer)
          unsub()
          resolve({ agent: ev.body.agent, timedOut: false })
        }
      })
      const timer = setTimeout(() => {
        unsub()
        resolve({ agent: this.get(agentId), timedOut: true })
      }, timeoutS * 1000)
    })
  }

  // ---- launch --------------------------------------------------------------------------------------------------

  async launch(s: LaunchSpec): Promise<Agent> {
    const { db, clock, config } = this.core
    const project = this.d.projects.assertActive(s.projectId)
    if (s.resume && s.sandboxed) throw new PrincipiaError('invalid_args', 'a sandboxed agent never resumes a session')
    if (this.d.queue.isPaused()) throw new PrincipiaError('paused', 'the run queue is paused; nothing new starts', { hint: 'queue.status shows why' })
    const used = this.d.diskUsedPct(config.dataDir)
    if (used >= config.diskMaxUsedPct) {
      throw new PrincipiaError('limit_exceeded', `the disk is ${used.toFixed(0)}% full; new agents are refused at ${config.diskMaxUsedPct}%`, { hint: 'free disk space (old worktrees, logs)' })
    }
    if (!this.d.daemon.connected()) throw new PrincipiaError('unavailable', 'the session daemon is not running')
    const limits = this.clampToParent(AgentLimits.parse(s.limits ?? {}), s.parentId ?? null)
    const name = s.name ?? defaultName(s.prompt)

    let worktreeId: string | null = null
    let cwd = project.repoPath
    if (s.worktree === 'main') {
      const busy = db.get<{ id: string; name: string }>(
        `SELECT id, name FROM agents WHERE project_id = :p AND worktree_id IS NULL AND (state NOT IN ('done','failed','interrupted') OR resume_pending = 1) LIMIT 1`,
        { p: project.id },
      )
      if (busy) throw new PrincipiaError('conflict', `the main checkout is in use by agent ${busy.name} (${busy.id})`, { hint: 'launch in a new worktree' })
    } else if (s.worktree === 'new') {
      const wt = await this.d.worktrees.create({ projectId: project.id, hint: name })
      worktreeId = wt.id
      cwd = wt.path
    } else {
      const wt = this.d.worktrees.get(s.worktree)
      if (wt.projectId !== project.id || wt.removedAt) throw new PrincipiaError('invalid_args', 'that worktree is not a live worktree of this project')
      if (this.d.worktrees.liveAgentIn(wt.id)) throw new PrincipiaError('conflict', 'an agent is already running in that worktree')
      worktreeId = wt.id
      cwd = wt.path
    }

    const now = iso(clock.now())
    const id = newId('agent', clock.now())
    const token = randomToken(32)
    const sessionId = s.resume?.sessionId ?? (s.cli === 'claude' ? randomUUID() : null)
    db.tx(() => {
      db.run(
        `INSERT INTO agents(id, project_id, worktree_id, parent_id, name, cli, model, permission_mode, state, session_id, cwd, origin, sandboxed,
           limits, token_hash, cost_day, created_at, updated_at, started_at, active_since, avatar, auto_name)
         VALUES (:id, :projectId, :worktreeId, :parentId, :name, :cli, :model, :permissionMode, 'busy', :sessionId, :cwd, :origin, :sandboxed,
           :limits, :tokenHash, :day, :now, :now, :now, :now, :avatar, :autoName)`,
        {
          id,
          projectId: project.id,
          worktreeId,
          parentId: s.parentId ?? null,
          name,
          cli: s.cli,
          model: s.model ?? null,
          // a worker runs exactly as its parent does: an agent must not launch itself out of the owner's approvals
          permissionMode: s.parentId ? this.get(s.parentId).permissionMode : s.permissionMode === undefined ? this.core.config.permissionMode : s.permissionMode,
          sessionId,
          cwd,
          origin: json(s.origin),
          sandboxed: s.sandboxed ? 1 : 0,
          limits: json(limits),
          tokenHash: sha256Hex(token),
          day: now.slice(0, 10),
          now,
          avatar: s.avatar ?? null,
          autoName: s.name === undefined ? 1 : 0,
        },
      )
      let runId = s.runId
      if (runId) {
        db.run(`UPDATE runs SET agent_id = :id, status = 'running', started_at = :now WHERE id = :runId`, { id, now, runId })
      } else {
        runId = newId('run', clock.now())
        db.run(`INSERT INTO runs(id, agent_id, trigger, status, queued_at, started_at) VALUES (:runId, :id, :trigger, 'running', :now, :now)`, {
          runId,
          id,
          trigger: s.trigger,
          now,
        })
      }
      db.run('UPDATE agents SET run_id = :runId WHERE id = :id', { id, runId })
    })
    if (s.sandboxSpawn) {
      if (!s.sandboxed) throw new PrincipiaError('invalid_args', 'a sandbox spawn is only for sandboxed agents')
      this.sandboxSpawns.set(id, s.sandboxSpawn)
    }
    const created = this.get(id)
    this.core.bus.publish({ type: 'agent.created', agent: created })
    this.publishRun(id)
    try {
      if (s.resume?.transcript && s.cli === 'claude') {
        const t = placeTranscript(config.claudeProjectsDir, s.resume.transcript, cwd, s.resume.sessionId)
        // the session's past turns are not read in again (nor priced again): only what this agent adds
        db.run('UPDATE agents SET transcript_path = :path, transcript_offset = :size WHERE id = :id', { id, path: t.path, size: t.size })
      }
      await this.spawn(id, token, s.resume ? { kind: 'resume', note: s.prompt } : { kind: 'new', prompt: s.prompt })
    } catch (e) {
      const err = PrincipiaError.from(e)
      this.setState(id, 'failed', 'exit_error', `could not start: ${err.message}`)
      // a worktree made for this launch is thrown away: a retry must not leave one behind per attempt
      if (s.worktree === 'new' && worktreeId) {
        await this.d.worktrees.discard(worktreeId).catch((de: unknown) => this.core.log.warn('could not discard the worktree of a failed launch', { agentId: id, worktreeId, error: PrincipiaError.from(de).message }))
      }
      throw err
    }
    return this.get(id)
  }

  /** a worker never gets more than the agent that launched it: each limit is capped at the parent's own */
  private clampToParent(limits: AgentLimits, parentId: string | null): AgentLimits {
    if (!parentId) return limits
    const p = this.get(parentId).limits
    const parentBudget = p.dailyBudgetUsd ?? this.core.config.defaultDailyBudgetUsd
    return {
      ...limits,
      wallTimeMin: Math.min(limits.wallTimeMin, p.wallTimeMin),
      stuckAfterMin: Math.min(limits.stuckAfterMin, p.stuckAfterMin),
      memoryMaxMb: limits.memoryMaxMb === null ? p.memoryMaxMb : p.memoryMaxMb === null ? limits.memoryMaxMb : Math.min(limits.memoryMaxMb, p.memoryMaxMb),
      dailyBudgetUsd: parentBudget === null ? limits.dailyBudgetUsd : Math.min(limits.dailyBudgetUsd ?? parentBudget, parentBudget),
    }
  }

  /** Claude Code settings whose hooks report state: `principia hook` for every Claude Code hook */
  private settingsJson(allow: string[] = []): string {
    const hooks: Record<string, unknown[]> = {}
    for (const name of CLAUDE_HOOK_NAMES) {
      const tool = name === 'PreToolUse' || name === 'PostToolUse' || name === 'PermissionRequest'
      // the event name on argv lets the CLI arm the right deadline (PermissionRequest waits for the owner)
      const hook = { type: 'command', command: `${shellWord(this.core.config.hookBin)} hook ${name}`, ...(name === 'PermissionRequest' ? { timeout: PERMISSION_HOOK_WAIT_S + 30 } : name === 'MessageDisplay' ? { timeout: 3 } : {}) }
      hooks[name] = [{ ...(tool ? { matcher: '*' } : {}), hooks: [hook] }]
    }
    // Claude's multiple-choice question tool only draws in a terminal nobody watches: the agent would wait there
    // until the stuck check ends it. Denied, the agent asks in its reply and ends its turn, and the owner answers in chat.
    return JSON.stringify({ hooks, permissions: { deny: ['AskUserQuestion'], ...(allow.length ? { allow } : {}) } }, null, 2)
  }

  /** the settings file (in the agent's own dir, 0600) */
  private writeSettings(agentId: string): string {
    const path = join(this.agentDir(agentId), 'settings.json')
    // opening a picture from a message, or the notes every agent is told to read, never asks. Rules, not --add-dir:
    // that one stops at a trust question
    const notes = this.d.projects.get(String(this.row(agentId).project_id)).notesPath
    writeFileSync(path, this.settingsJson([`Read(/${this.core.config.imagesDir}/**)`, `Read(/${notes})`]), { mode: 0o600 })
    return path
  }

  /** the connected apps (connectors.ts) as MCP servers on principiad; the token is the agent's own, read from its env */
  private mcpUrl(slug: string): string {
    return `${this.core.config.agentUrl}/v1/mcp/${slug}`
  }

  private claudeMcp(agentId: string): string[] {
    const slugs = this.d.connectors.ready()
    if (!slugs.length) return []
    const path = join(this.agentDir(agentId), 'mcp.json')
    const headers = { Authorization: `Bearer \${${AGENT_ENV.token}}` }
    writeFileSync(path, JSON.stringify({ mcpServers: Object.fromEntries(slugs.map((s) => [s, { type: 'http', url: this.mcpUrl(s), headers }])) }, null, 2), { mode: 0o600 })
    return ['--mcp-config', path]
  }

  private codexMcp(): string[] {
    return this.d.connectors.ready().flatMap((s) => ['-c', `mcp_servers.${s}.url=${JSON.stringify(this.mcpUrl(s))}`, '-c', `mcp_servers.${s}.bearer_token_env_var=${JSON.stringify(AGENT_ENV.token)}`])
  }

  private agentDir(agentId: string): string {
    const dir = join(this.core.config.dataDir, 'agents', agentId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  /** the environment of an agent's process: a few base vars, the project's env (unless sandboxed), Principia's */
  private buildEnv(r: Record<string, unknown>, token: string): Record<string, string> {
    const env: Record<string, string> = {}
    for (const k of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL', 'TMPDIR', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
      const v = process.env[k]
      if (v !== undefined) env[k] = v
    }
    env.TERM = 'xterm-256color'
    env.COLORTERM = 'truecolor'
    // the pinned CLI version stays pinned: Claude Code must not update itself under us (runtime.pin)
    env.DISABLE_AUTOUPDATER = '1'
    if (Number(r.sandboxed) !== 1) {
      // where an agent saves what it makes (reports, drafts): routines imported from v1 write to $ARTIFACTS_DIR
      const artifacts = join(this.core.config.dataDir, 'artifacts', String(r.id))
      mkdirSync(artifacts, { recursive: true, mode: 0o700 })
      env.ARTIFACTS_DIR = artifacts
      Object.assign(env, this.d.projects.env(String(r.project_id)))
    }
    env[AGENT_ENV.url] = this.core.config.agentUrl
    env[AGENT_ENV.token] = token
    env[AGENT_ENV.agentId] = String(r.id)
    env[AGENT_ENV.projectId] = String(r.project_id)
    if (r.worktree_id) env[AGENT_ENV.port] = String(this.d.worktrees.get(String(r.worktree_id)).port)
    return env
  }

  private cliArgs(r: Record<string, unknown>, settingsPath: string, mode: { kind: 'new'; prompt: string } | { kind: 'resume'; note: string }): { file: string; args: string[] } {
    const { config } = this.core
    const model = r.model ? String(r.model) : null
    if (String(r.cli) === 'codex') {
      const base = ['-c', `notify=${JSON.stringify([config.hookBin, 'notify'])}`, ...this.codexMcp(), ...(model ? ['-m', model] : [])]
      // '--' ends the options: a prompt or note starting with '-' is text, never a CLI flag
      if (mode.kind === 'new') return { file: config.codexBin, args: [...base, '--', mode.prompt] }
      if (!r.session_id) throw new PrincipiaError('conflict', 'this codex agent never reported its session id; it cannot be resumed')
      return { file: config.codexBin, args: [...base, 'resume', String(r.session_id), '--', mode.note] }
    }
    const project = this.d.projects.get(String(r.project_id))
    const notes = project.notesPath
    // the owner added this project, which is trusting it: an agent's terminal must never sit at the trust prompt
    try {
      ensureClaudeTrust(config.claudeJsonPath, project.repoPath)
    } catch (e) {
      this.core.log.warn('could not mark the project trusted in Claude Code', { projectId: project.id, error: PrincipiaError.from(e).message })
    }
    const permissionMode = r.permission_mode ? String(r.permission_mode) : null
    const base = [
      // takes any number of files: another option must follow it
      ...this.claudeMcp(String(r.id)),
      '--settings',
      settingsPath,
      '--append-system-prompt',
      `Project notes live in ${notes}: read them first, and add what the next agent should know. ${CHAT_NOTE}`,
      ...(model ? ['--model', model] : []),
      ...(permissionMode ? ['--permission-mode', permissionMode] : []),
    ]
    if (mode.kind === 'new') return { file: config.claudeBin, args: [...base, '--session-id', String(r.session_id), '--', mode.prompt] }
    return { file: config.claudeBin, args: [...base, '--resume', String(r.session_id), '--', mode.note] }
  }

  private async spawn(agentId: string, token: string, mode: { kind: 'new'; prompt: string } | { kind: 'resume'; note: string }): Promise<void> {
    const r = this.row(agentId)
    const generation = Number(r.generation) + 1
    const procId = `${agentId}-g${generation}`
    const limits = this.toAgent(r).limits
    let file: string
    let args: string[]
    let cwd = String(r.cwd)
    let env = this.buildEnv(r, token)
    if (Number(r.sandboxed) === 1) {
      // only ever inside its sandbox: no sandbox builder (e.g. after a principiad restart) means it does not run
      const build = this.sandboxSpawns.get(agentId)
      if (!build) throw new PrincipiaError('sandbox_violation', 'a sandboxed agent runs only in the sandbox it was approved with; it is not restarted')
      if (mode.kind !== 'new' || String(r.cli) !== 'claude') throw new PrincipiaError('sandbox_violation', 'sandboxed agents run claude once and are not resumed')
      const sb = build(env)
      // inside the sandbox nothing of the host is visible: settings go inline, no notes file
      ;({ file, cwd, env } = sb)
      args = [...sb.args, '--settings', this.settingsJson(), '--session-id', String(r.session_id), '--', mode.prompt]
    } else {
      ;({ file, args } = this.cliArgs(r, this.writeSettings(agentId), mode))
    }
    // recorded before the daemon is asked: a crash or a lost reply after the daemon spawned never leaves a process
    // nobody owns (reconcile finds it by proc_id), and the generation is spent so the next procId never collides
    this.core.db.run('UPDATE agents SET proc_id = :procId, generation = :generation WHERE id = :id', { id: agentId, procId, generation })
    try {
      // the spec carries the env: it goes over the 0600 socket only and is never logged
      await this.d.daemon.request('spawn', {
        procId,
        file,
        args,
        cwd,
        env,
        memoryMaxMb: limits.memoryMaxMb,
        meta: { agentId, generation },
      })
    } catch (e) {
      this.core.db.run('UPDATE agents SET proc_id = NULL WHERE id = :id AND proc_id = :procId', { id: agentId, procId })
      // the daemon may have spawned it before the request failed (timeout, dropped connection): make sure it ends
      void this.d.daemon.request('signal', { procId, signal: 'SIGTERM', graceMs: 5000 }).catch(() => undefined)
      throw e
    }
    this.core.log.info('agent spawned', { agentId, procId, cli: String(r.cli), cwd, sandboxed: Number(r.sandboxed) === 1, memoryMaxMb: limits.memoryMaxMb })
    await this.attachLog(agentId, procId, null)
  }

  // ---- terminal log (survives principiad restarts without loss or doubles) --------------------------------------

  private logPath(agentId: string, procId: string): string {
    return join(this.agentDir(agentId), `term-${procId.slice(agentId.length + 1)}.log`)
  }

  private async attachLog(agentId: string, procId: string, info: daemon.ProcInfo | null): Promise<void> {
    const path = this.logPath(agentId, procId)
    let offset = 0
    if (info) {
      // cut our log back to what the daemon knows we saved, then continue from that ring offset
      const size = existsSync(path) ? statSync(path).size : 0
      if (info.markLog !== null && size > info.markLog) truncateSync(path, info.markLog)
      offset = info.markLog === null ? 0 : info.mark
      if (info.markLog === null && size > 0) truncateSync(path, 0)
    } else if (!existsSync(path)) {
      writeFileSync(path, '', { mode: 0o600 })
    }
    const log: ProcLog = { agentId, path, offset, markTimer: null }
    this.logs.set(procId, log)
    const res = await this.d.daemon.request('attach', { procId, from: offset })
    this.appendLog(procId, res.out.start, res.out.data)
    let end = res.info.out.end
    while (log.offset < end) {
      const c = await this.d.daemon.request('read', { procId, from: log.offset })
      if (!c.data) break
      this.appendLog(procId, c.start, c.data)
      end = Math.max(end, c.start + c.data.length)
    }
    this.scheduleMark(procId)
  }

  private appendLog(procId: string, start: number, data: string): void {
    const log = this.logs.get(procId)
    if (!log || !data) return
    let chunk = data
    let s = start
    if (s + chunk.length <= log.offset) return
    if (s < log.offset) {
      chunk = chunk.slice(log.offset - s)
      s = log.offset
    }
    try {
      appendFileSync(log.path, chunk)
    } catch (e) {
      // a full or unwritable disk must not take principiad down: the bytes stay in the daemon's ring (the mark is
      // not moved past them) and the next write tries again
      const now = Date.now()
      if (now - this.lastLogError > 60_000) {
        this.lastLogError = now
        this.core.log.error('terminal log write failed', { procId, error: e })
      }
      return
    }
    log.offset = s + chunk.length
    this.scheduleMark(procId)
  }

  private scheduleMark(procId: string): void {
    const log = this.logs.get(procId)
    if (!log || log.markTimer) return
    log.markTimer = setTimeout(() => {
      log.markTimer = null
      this.markNow(procId)
    }, LOG_MARK_EVERY_MS)
    log.markTimer.unref()
  }

  private markNow(procId: string): void {
    const log = this.logs.get(procId)
    if (!log || !existsSync(log.path)) return
    try {
      this.d.daemon.cast('mark', { procId, offset: log.offset, log: statSync(log.path).size })
    } catch (e) {
      this.core.log.warn('mark failed', { procId, error: e })
    }
  }

  /** the agent's terminal log on disk (everything principiad saved, older than the daemon's ring too) */
  terminalLogPath(agentId: string): string | null {
    const r = this.row(agentId)
    return r.proc_id ? this.logPath(agentId, String(r.proc_id)) : null
  }

  // ---- daemon events -------------------------------------------------------------------------------------------

  private onDaemonEvent(ev: daemon.DaemonEvent): void {
    // runs on the daemon socket's data callback: nothing here may throw out of it (it would kill principiad)
    try {
      this.handleDaemonEvent(ev)
    } catch (e) {
      this.core.log.error('daemon event handling failed', { procId: ev.proc, error: e })
    }
  }

  private handleDaemonEvent(ev: daemon.DaemonEvent): void {
    const agentId = this.logs.get(ev.proc)?.agentId ?? this.agentIdOfProc(ev.proc)
    if (!agentId) return
    if (ev.e === 'data') {
      this.appendLog(ev.proc, ev.start, ev.d)
      for (const fn of this.termListeners) this.safely(() => fn({ agentId, procId: ev.proc, e: 'data', start: ev.start, data: ev.d }))
    } else {
      for (const fn of this.termListeners) this.safely(() => fn({ agentId, procId: ev.proc, e: 'exit', exit: ev.exit }))
      void this.locks.run(agentId, () => this.onExit(agentId, ev.proc, ev.exit)).catch((e) => this.core.log.error('exit handling failed', { agentId, error: e }))
    }
  }

  private safely(fn: () => void): void {
    try {
      fn()
    } catch (e) {
      this.core.log.error('terminal listener failed', { error: e })
    }
  }

  private agentIdOfProc(procId: string): string | null {
    return this.core.db.get<{ id: string }>('SELECT id FROM agents WHERE proc_id = :procId', { procId })?.id ?? null
  }

  private async onExit(agentId: string, procId: string, exit: daemon.ExitInfo): Promise<void> {
    const r = this.row(agentId)
    if (r.proc_id !== procId) return
    const log = this.logs.get(procId)
    if (log) {
      if (log.markTimer) clearTimeout(log.markTimer)
      log.markTimer = null
      this.markNow(procId)
    }
    let tail = ''
    try {
      const from = Math.max(0, (log?.offset ?? 0) - 8192)
      tail = (await this.d.daemon.request('read', { procId, from })).data
    } catch {
      tail = ''
    }
    this.logs.delete(procId)
    this.core.db.run('UPDATE agents SET proc_id = NULL WHERE id = :id', { id: agentId })
    void this.d.daemon.request('release', { procId }).catch(() => undefined)
    const a = this.toAgent(r)
    this.live.delete(agentId)
    this.unfinished.delete(agentId)
    this.ingestTranscript(agentId)
    // its subagents ended with it
    this.subagentWatch.delete(agentId)
    this.refreshSubagents(agentId)
    if (isTerminal(a.state)) return
    // only a failing exit is looked at, and only for the CLI's own error lines (an agent's text can mention logins)
    const problem = exit.oom || exit.code === 0 ? null : detectAccountProblem(stripAnsi(tail).slice(-2000), { strict: true })
    const pending = r.pending_report ? (JSON.parse(String(r.pending_report)) as { status: 'done' | 'failed'; summary: string }) : null
    if (exit.oom) this.setState(agentId, 'failed', 'memory_cap', `the agent used more than ${a.limits.memoryMaxMb} MB and was killed`)
    else if (pending) this.finishReport(agentId, pending)
    else if (problem) this.accountProblem(agentId, problem)
    else if (exit.code === 0) this.setState(agentId, 'done', 'exit_ok', null)
    else this.setState(agentId, 'failed', 'exit_error', `exited with ${exit.code === null ? `signal ${exit.signal}` : `code ${exit.code}`}`)
  }

  /**
   * After principiad (re)starts or the daemon reconnects: re-attach live processes, handle exits that happened
   * meanwhile, and resume mid-task agents whose processes are gone (a reboot).
   */
  async reconcile(): Promise<void> {
    const { procs } = await this.d.daemon.request('list', {})
    const byId = new Map(procs.map((p) => [p.procId, p]))
    const rows = this.core.db.all(`SELECT * FROM agents WHERE state NOT IN ('done','failed','interrupted') OR proc_id IS NOT NULL`)
    for (const r of rows) {
      const agentId = String(r.id)
      await this.locks.run(agentId, async () => {
        const procId = r.proc_id ? String(r.proc_id) : null
        const p = procId ? byId.get(procId) : undefined
        if (procId && p && !p.exited) {
          if (!this.logs.has(procId)) await this.attachLog(agentId, procId, p)
          // hooks sent while principiad was down are lost: catch up on what the transcript says happened meanwhile
          this.ingestTranscript(agentId)
          this.refreshSubagents(agentId)
          return
        }
        if (procId && p?.exited) {
          if (!this.logs.has(procId)) this.logs.set(procId, { agentId, path: this.logPath(agentId, procId), offset: p.out.end, markTimer: null })
          await this.onExit(agentId, procId, p.exited)
          return
        }
        // the process is gone without an exit we saw: the machine (or the daemon) restarted
        this.core.db.run('UPDATE agents SET proc_id = NULL WHERE id = :id', { id: agentId })
        this.refreshSubagents(agentId)
        const a = this.toAgent(r)
        if (isTerminal(a.state)) return
        const midTask = MID_TASK.includes(a.state) && a.sessionId !== null
        // parked first, so the run it holds keeps its routine slot and the main checkout while it waits
        if (midTask) this.core.db.run('UPDATE agents SET resume_pending = 1 WHERE id = :id', { id: agentId })
        this.setState(agentId, 'interrupted', 'reboot', midTask ? 'the server restarted mid-task; resuming' : 'the server restarted')
        if (midTask) await this.resumeParkedLocked(agentId, 'The server restarted while you were working (reboot). Your session was resumed: check where you were and continue the task.')
      })
    }
    // processes of ours that no agent row points at (principiad died between spawn and recording it): end them
    const owned = new Set(this.core.db.all<{ proc_id: string }>('SELECT proc_id FROM agents WHERE proc_id IS NOT NULL').map((x) => x.proc_id))
    for (const p of procs) {
      const meta = p.meta as { agentId?: unknown } | null | undefined
      if (p.exited || typeof meta?.agentId !== 'string' || owned.has(p.procId)) continue
      this.core.log.warn('ending an orphaned agent process', { procId: p.procId, agentId: meta.agentId })
      await this.d.daemon.request('signal', { procId: p.procId, signal: 'SIGTERM', graceMs: 5000 }).catch(() => undefined)
    }
  }

  /**
   * Resumes a parked agent (usage limit, logout, reboot mid-task). A paused queue or a missing daemon keeps it
   * parked for the next queue resume; any other failure ends the wait and tells the owner.
   */
  private async resumeParkedLocked(agentId: string, note: string): Promise<void> {
    try {
      await this.resumeLocked(agentId, note)
    } catch (e) {
      const err = PrincipiaError.from(e)
      if (err.code === 'paused' || err.code === 'unavailable') {
        this.setState(agentId, 'interrupted', this.toAgent(this.row(agentId)).stateReason, 'resumes when the run queue resumes')
        return
      }
      this.core.log.warn('resume of a parked agent failed', { agentId, error: e })
      this.core.db.run('UPDATE agents SET resume_pending = 0 WHERE id = :id', { id: agentId })
      const a = this.setState(agentId, 'interrupted', this.toAgent(this.row(agentId)).stateReason, `could not resume: ${err.message}`)
      this.d.inbox.create({ kind: 'failed', title: `${a.name} could not be resumed`, body: err.message, agentId })
    }
  }

  // ---- state ---------------------------------------------------------------------------------------------------

  setState(agentId: string, state: AgentState, reason: StateReason | null, detail: string | null): Agent {
    const { db, clock, bus, redactor } = this.core
    const before = this.get(agentId)
    const now = iso(clock.now())
    const terminal = isTerminal(state)
    const wasWorking = WORKING.includes(before.state)
    const working = WORKING.includes(state)
    const row = this.row(agentId)
    const since = row.active_since ? Date.parse(String(row.active_since)) : clock.now()
    db.run(
      `UPDATE agents SET state = :state, state_reason = :reason, state_detail = :detail, updated_at = :now,
         ended_at = CASE WHEN :terminal = 1 THEN :now ELSE NULL END,
         work_ms = work_ms + :addMs, active_since = :activeSince,
         resume_pending = CASE WHEN :state IN ('done','failed') THEN 0 ELSE resume_pending END,
         cleared_at = CASE WHEN :news = 1 THEN NULL ELSE cleared_at END WHERE id = :id`,
      {
        id: agentId,
        news: isNews(before, state, reason, detail) ? 1 : 0,
        state,
        reason,
        detail: detail === null ? null : redactor.string(detail).slice(0, 2000),
        now,
        terminal: terminal ? 1 : 0,
        addMs: wasWorking && !working ? Math.max(0, clock.now() - since) : 0,
        activeSince: working ? (wasWorking ? iso(since) : now) : null,
      },
    )
    const a = this.get(agentId)
    if (before.state === a.state && before.stateReason === a.stateReason && before.stateDetail === a.stateDetail && before.clearedAt === a.clearedAt) return a
    bus.publish({ type: 'agent.updated', agent: a })
    if (before.state !== state) this.sideEffects(before, a)
    return a
  }

  private sideEffects(before: Agent, a: Agent): void {
    const { inbox } = this.d
    // a question only stands while the agent is still waiting: once it works, idles or ends, the item is stale
    if (a.state !== 'needs_input' && a.state !== 'needs_permission') inbox.resolveWhere({ agentId: a.id, kind: 'needs_input' })
    if (a.state === 'busy' || a.state === 'compacting' || isTerminal(a.state)) inbox.resolveWhere({ agentId: a.id, kind: 'stuck' })
    // it works again: that it once failed or looked stuck is old news
    if (a.state === 'busy' || a.state === 'compacting') inbox.resolveWhere({ agentId: a.id, kind: 'failed' })
    if (a.state === 'needs_input' && !a.clearedAt && !inbox.hasOpen('needs_input', { agentId: a.id })) {
      inbox.create({ kind: 'needs_input', title: `${a.name} needs your input`, body: a.stateDetail ?? '', agentId: a.id })
    }
    if (a.state === 'failed' && a.stateReason !== 'stopped') {
      inbox.create({ kind: 'failed', title: `${a.name} failed (${a.stateReason ?? 'error'})`, body: a.stateDetail ?? a.report ?? '', agentId: a.id })
    }
    if (a.state === 'done' && a.origin.kind === 'owner' && a.parentId === null && a.stateReason !== 'stopped') {
      inbox.create({ kind: 'done', title: `${a.name} is done`, body: a.report ?? '', agentId: a.id })
    }
    if (isTerminal(a.state) && !isTerminal(before.state)) {
      for (const ap of this.core.db.all<{ id: string }>(`SELECT id FROM approvals WHERE agent_id = :id AND status = 'pending' AND kind = 'permission'`, { id: a.id })) {
        this.d.approvals.cancel(ap.id, 'the agent ended')
      }
      this.finishRun(a)
      for (const fn of this.endedListeners) fn(a)
    }
  }

  private finishRun(a: Agent): void {
    const runId = this.core.db.get<{ run_id: string | null }>('SELECT run_id FROM agents WHERE id = :id', { id: a.id })?.run_id
    if (!runId) return
    const status: Run['status'] = a.state === 'done' ? 'succeeded' : a.state === 'failed' ? 'failed' : 'interrupted'
    this.core.db.run(`UPDATE runs SET status = :status, ended_at = :now, reason = :reason, cost_usd = :cost WHERE id = :runId`, {
      runId,
      status,
      now: iso(this.core.clock.now()),
      reason: a.state === 'done' ? null : (a.stateReason ?? null),
      cost: a.costUsdToday,
    })
    this.publishRun(a.id)
  }

  private publishRun(agentId: string): void {
    const r = this.core.db.get('SELECT r.* FROM runs r JOIN agents a ON a.run_id = r.id WHERE a.id = :id', { id: agentId })
    if (r) this.core.bus.publish({ type: 'run.updated', run: toRun(r) })
  }

  // ---- commands ------------------------------------------------------------------------------------------------

  async stopAgent(agentId: string, o: { state?: 'done' | 'failed'; reason?: StateReason; detail?: string | null } = {}): Promise<Agent> {
    return this.locks.run(agentId, async () => {
      const r = this.row(agentId)
      const a = this.toAgent(r)
      if (Number(r.resume_pending) === 1) {
        // parked (usage limit, logout, reboot): stopping it means it is not resumed later
        this.core.db.run('UPDATE agents SET resume_pending = 0 WHERE id = :id', { id: agentId })
        if (!r.proc_id) return this.setState(agentId, o.state ?? 'done', o.reason ?? 'stopped', o.detail ?? null)
      }
      if (isTerminal(a.state) && !r.proc_id) return a
      const out = isTerminal(a.state) ? a : this.setState(agentId, o.state ?? 'done', o.reason ?? 'stopped', o.detail ?? null)
      if (r.proc_id) {
        try {
          await this.d.daemon.request('signal', { procId: String(r.proc_id), signal: 'SIGTERM', graceMs: 5000 })
        } catch (e) {
          this.core.log.warn('stop signal failed', { agentId, error: e })
        }
      }
      return out
    })
  }

  async resume(agentId: string, note: string | undefined): Promise<Agent> {
    return this.locks.run(agentId, () => this.resumeLocked(agentId, note ?? 'You were stopped and are being resumed. Check where you were and continue.'))
  }

  private async resumeLocked(agentId: string, note: string): Promise<Agent> {
    const r = this.row(agentId)
    const a = this.toAgent(r)
    if (r.proc_id) return a
    if (!a.sessionId) throw new PrincipiaError('conflict', 'this agent has no CLI session to resume')
    if (this.d.queue.isPaused()) throw new PrincipiaError('paused', 'the run queue is paused')
    if (!this.d.daemon.connected()) throw new PrincipiaError('unavailable', 'the session daemon is not running')
    // a new token for the new process: the old one dies with it
    const token = randomToken(32)
    const now = iso(this.core.clock.now())
    this.core.db.run(
      `UPDATE agents SET token_hash = :h, pending_report = NULL, stuck_notified = 0, started_at = :now, last_event_at = :now,
         resume_pending = 0, work_ms = 0 WHERE id = :id`,
      { id: agentId, h: sha256Hex(token), now },
    )
    const runId = r.run_id ? String(r.run_id) : null
    if (runId) {
      this.core.db.run(`UPDATE runs SET status = 'running', ended_at = NULL, reason = NULL WHERE id = :runId`, { runId })
    }
    await this.spawn(agentId, token, { kind: 'resume', note })
    const out = this.setState(agentId, 'busy', null, null)
    this.publishRun(agentId)
    return out
  }

  /**
   * agent.report: the outcome is recorded now; the agent ends once its turn ends (Stop hook), or at once if it is
   * not in a turn.
   */
  async report(agentId: string, status: 'done' | 'failed', summary: string): Promise<Agent> {
    const a = this.get(agentId)
    if (isTerminal(a.state)) {
      if (a.report === summary) return a
      throw new PrincipiaError('conflict', `the agent already ended (${a.state})`)
    }
    this.core.db.run('UPDATE agents SET report = :summary, pending_report = :p WHERE id = :id', {
      id: agentId,
      summary: this.core.redactor.string(summary),
      p: json({ status, summary }),
    })
    if (a.state === 'idle' || a.state === 'needs_input') return this.finishReport(agentId, { status, summary })
    const out = this.get(agentId)
    this.core.bus.publish({ type: 'agent.updated', agent: out })
    return out
  }

  private finishReport(agentId: string, p: { status: 'done' | 'failed'; summary: string }): Agent {
    this.core.db.run('UPDATE agents SET pending_report = NULL WHERE id = :id', { id: agentId })
    const out = this.setState(agentId, p.status, 'reported', p.summary.slice(0, 2000))
    const procId = this.row(agentId).proc_id
    if (procId) void this.d.daemon.request('signal', { procId: String(procId), signal: 'SIGTERM', graceMs: 5000 }).catch(() => undefined)
    return out
  }

  /** agent.send: into the terminal if the agent waits for input, queued while it works, resumed if it ended. */
  async send(agentId: string, text: string, from: string | null): Promise<{ agent: Agent; delivery: 'delivered' | 'queued' | 'resumed' }> {
    return this.locks.run(agentId, async () => {
      const body = from ? `[message from ${from}]\n${text}` : text
      const r = this.row(agentId)
      const a = this.toAgent(r)
      if (!r.proc_id || isTerminal(a.state)) {
        const agent = await this.resumeLocked(agentId, body)
        return { agent, delivery: 'resumed' as const }
      }
      if (a.state === 'idle' || a.state === 'needs_input') {
        this.typeInto(String(r.proc_id), body)
        return { agent: a, delivery: 'delivered' as const }
      }
      this.core.db.run('INSERT INTO agent_messages(agent_id, text, created_at) VALUES (:agentId, :text, :now)', { agentId, text: body, now: iso(this.core.clock.now()) })
      return { agent: a, delivery: 'queued' as const }
    })
  }

  /**
   * types a message into the CLI as a bracketed paste, then Enter. Control characters are removed first: an ESC
   * would let the text end the paste early and type raw keys (Ctrl-U, `!cmd`) into the agent's terminal.
   */
  private typeInto(procId: string, text: string): void {
    this.d.daemon.cast('write', { procId, data: `\u001b[200~${pasteSafe(text)}\u001b[201~` })
    setTimeout(() => this.d.daemon.cast('write', { procId, data: '\r' }), 150).unref()
  }

  private deliverQueued(agentId: string, procId: string): boolean {
    const msgs = this.core.db.all<{ id: number; text: string }>('SELECT id, text FROM agent_messages WHERE agent_id = :agentId AND delivered_at IS NULL ORDER BY id', { agentId })
    if (!msgs.length) return false
    // one turn's worth at most: the rest waits for the next turn end
    const batch: typeof msgs = []
    let size = 0
    for (const m of msgs) {
      if (batch.length && size + m.text.length > DELIVER_MAX_CHARS) break
      batch.push(m)
      size += m.text.length
    }
    this.typeInto(procId, batch.map((m) => m.text).join('\n\n'))
    this.core.db.run('UPDATE agent_messages SET delivered_at = :now WHERE agent_id = :agentId AND delivered_at IS NULL AND id <= :last', {
      agentId,
      now: iso(this.core.clock.now()),
      last: batch.at(-1)!.id,
    })
    return true
  }

  /** terminal input from the one writer (WS term.input) */
  write(agentId: string, data: string): void {
    const procId = this.row(agentId).proc_id
    if (!procId) throw new PrincipiaError('conflict', 'the agent has no running process')
    this.d.daemon.cast('write', { procId: String(procId), data })
  }

  async resize(agentId: string, cols: number, rows: number): Promise<void> {
    const procId = this.row(agentId).proc_id
    if (procId) await this.d.daemon.request('resize', { procId: String(procId), cols, rows })
  }

  procOf(agentId: string): string | null {
    const p = this.row(agentId).proc_id
    return p ? String(p) : null
  }

  // ---- hooks ---------------------------------------------------------------------------------------------------

  async hook(req: HookRequest, caller: Agent): Promise<HookReply> {
    if (req.agentId !== caller.id) throw new PrincipiaError('forbidden', 'an agent reports only its own hooks')
    const agentId = caller.id
    const { db, clock } = this.core
    const now = iso(clock.now())
    db.run('UPDATE agents SET last_event_at = :now, stuck_notified = 0 WHERE id = :id', { id: agentId, now })

    if (req.source === 'claude') {
      const p = req.payload
      const tp = p.transcript_path ? this.trustedTranscriptPath(caller, p.transcript_path, p.session_id ?? null) : null
      if (tp) db.run('UPDATE agents SET transcript_path = :t WHERE id = :id', { id: agentId, t: tp })
      if (p.session_id) db.run('UPDATE agents SET session_id = COALESCE(session_id, :s) WHERE id = :id', { id: agentId, s: p.session_id })
      if (this.ingestTranscript(agentId)) return { ok: true }
      if (p.hook_event_name !== 'MessageDisplay') {
        this.subagentWatch.set(agentId, Date.now() + SUBAGENT_WATCH_MS)
        this.refreshSubagents(agentId)
      }
      if (p.hook_event_name === 'MessageDisplay') {
        // a subagent's text is not the reply
        if (!p.agent_id) this.onMessageDisplay(agentId, p)
        return { ok: true }
      }
      // the reply is over (or never got its last piece): nothing is being written
      if (p.hook_event_name === 'Stop' || p.hook_event_name === 'UserPromptSubmit') this.live.delete(agentId)
      if (p.hook_event_name === 'Notification') {
        const problem = detectAccountProblem(p.message)
        if (problem) {
          this.accountProblem(agentId, problem)
          return { ok: true }
        }
      }
    } else {
      const p = req.payload
      if (p['thread-id']) db.run('UPDATE agents SET session_id = COALESCE(session_id, :s) WHERE id = :id', { id: agentId, s: p['thread-id'] })
      const items: Omit<TranscriptItem, 'seq' | 'at'>[] = []
      for (const m of p['input-messages'] ?? []) items.push({ role: 'user', text: m, toolName: null })
      if (p['last-assistant-message']) items.push({ role: 'assistant', text: p['last-assistant-message'], toolName: null })
      if (items.length) this.addTranscript(agentId, items)
      const problem = p['last-assistant-message'] ? detectAccountProblem(p['last-assistant-message'].slice(0, 2000), { strict: true }) : null
      if (problem) {
        this.accountProblem(agentId, problem)
        return { ok: true }
      }
      this.refreshSubagents(agentId)
    }

    const cur = this.get(agentId)
    // parked by an account problem: the dying process's last hooks do not wake it
    if (cur.state === 'interrupted' && (cur.stateReason === 'usage_limit' || cur.stateReason === 'login_expired')) return { ok: true }
    if (req.source === 'claude' && req.payload.hook_event_name === 'PermissionRequest' && NEVER_ASKED.has(req.payload.tool_name) && !this.row(agentId).sandboxed) {
      return { ok: true, permission: { behavior: 'allow' } }
    }
    const change = stateFromHook(cur.state, req)
    if (change) {
      const over = change.state === 'idle' && change.reason === 'turn_ended'
      const notice = change.state === 'needs_input' && IDLE_NOTICE.test(change.detail?.trim() ?? '')
      // the notice comes a minute after the end: the question found then still stands
      const asks = notice && cur.state === 'idle' && cur.stateDetail ? cur.stateDetail : over || notice ? this.askedAtTheEnd(agentId, req) : null
      this.setState(agentId, change.state, change.reason, asks ?? change.detail)
    }

    if (req.source === 'claude' && req.payload.hook_event_name === 'PermissionRequest') return this.permission(agentId, req.payload.tool_name, req.payload.tool_input)
    const turnEnded = (req.source === 'claude' && req.payload.hook_event_name === 'Stop') || (req.source === 'codex' && req.payload.type === 'agent-turn-complete')
    if (turnEnded) await this.onTurnEnded(agentId)
    return { ok: true }
  }

  /**
   * The transcript path a hook reports, only when it is this agent's own Claude Code session file: <claude projects
   * dir>/<project>/<session id>.jsonl. principiad reads it as itself, so anything else would let an agent import any
   * host file into its transcript. Sandboxed agents' paths are inside their sandbox and never read.
   */
  private trustedTranscriptPath(caller: Agent, path: string, sessionId: string | null): string | null {
    if (caller.sandboxed) return null
    const session = caller.sessionId ?? sessionId
    if (!session || basename(path) !== `${session}.jsonl`) return null
    try {
      const root = realpathSync(this.core.config.claudeProjectsDir)
      const real = realpathSync(path)
      if (!real.startsWith(root + sep) || real.slice(root.length + 1).split(sep).length !== 2) return null
      return real
    } catch {
      return null
    }
  }

  /** the question its last reply ended with, if any */
  private askedAtTheEnd(agentId: string, req: HookRequest): string | null {
    const said = req.source === 'claude' ? (req.payload as { last_assistant_message?: unknown }).last_assistant_message : null
    if (typeof said === 'string') return closingQuestion(said)
    const last = this.core.db.get<{ role: string; text: string }>(`SELECT role, text FROM transcript WHERE agent_id = :agentId AND role IN ('user','assistant') ORDER BY seq DESC LIMIT 1`, { agentId })
    // a long text is stored cut: its end is not known
    return last?.role === 'assistant' && last.text.length < TRANSCRIPT_TEXT_MAX ? closingQuestion(last.text) : null
  }

  private async onTurnEnded(agentId: string): Promise<void> {
    const r = this.row(agentId)
    if (r.pending_report) {
      this.finishReport(agentId, JSON.parse(String(r.pending_report)) as { status: 'done' | 'failed'; summary: string })
      return
    }
    if (r.proc_id && this.deliverQueued(agentId, String(r.proc_id))) return
    // a routine's agent ends when its turn ends (nobody is there to talk to it)
    if (this.toAgent(r).origin.kind === 'routine') await this.stopAgent(agentId, { state: 'done', reason: 'turn_ended' })
  }

  private async permission(agentId: string, tool: string, input: unknown): Promise<HookReply> {
    const a = this.get(agentId)
    const detail = typeof input === 'string' ? input : JSON.stringify(this.core.redactor.value(input), null, 2)
    const ap = this.d.approvals.create({
      kind: 'permission',
      risky: false,
      agentId,
      title: `${a.name} wants to use ${tool}`,
      detail: detail ?? '',
      ttlMs: PERMISSION_HOOK_WAIT_S * 1000,
    })
    const decided = await this.d.approvals.wait(ap.id, PERMISSION_HOOK_WAIT_S * 1000)
    if (decided.status === 'approved') {
      this.setState(agentId, 'busy', null, null)
      return { ok: true, permission: { behavior: 'allow' } }
    }
    if (decided.status === 'denied') return { ok: true, permission: { behavior: 'deny', ...(decided.note ? { message: decided.note } : {}) } }
    this.d.approvals.cancel(ap.id, 'no decision in time; the terminal prompt stays')
    this.permissionLeftInTerminal(agentId, tool)
    return { ok: true, permission: { behavior: 'ask' } }
  }

  /** the hook gave up (timeout, restart): the question now waits at the agent's terminal prompt; say so in the inbox */
  private permissionLeftInTerminal(agentId: string, tool: string | null): void {
    const a = this.get(agentId)
    if (a.state !== 'needs_permission' || this.d.inbox.hasOpen('needs_input', { agentId })) return
    this.d.inbox.create({
      kind: 'needs_input',
      title: `${a.name} waits for permission in its terminal`,
      body: `${tool ? `It asked to use ${tool}. ` : ''}The approval is gone (no decision in time, or the server restarted); answer the prompt in the agent's terminal.`,
      agentId,
    })
  }

  /**
   * On start: a permission approval's hook died with the old process, so its decision could never reach the CLI.
   * Cancel those and point the owner at the terminal prompt instead.
   */
  cancelOrphanedPermissions(): void {
    const rows = this.core.db.all<{ id: string; agent_id: string | null }>(`SELECT id, agent_id FROM approvals WHERE status = 'pending' AND kind = 'permission'`)
    for (const r of rows) {
      this.d.approvals.cancel(r.id, 'the server restarted; answer the prompt in the agent terminal')
      if (r.agent_id) this.permissionLeftInTerminal(r.agent_id, null)
    }
  }

  // ---- transcript, cost, account problems ---------------------------------------------------------------------

  private addTranscript(agentId: string, items: Omit<TranscriptItem, 'seq' | 'at'>[]): void {
    if (!items.length) return
    const { db, clock, redactor } = this.core
    let seq = this.lastSeq(agentId)
    const at = iso(clock.now())
    for (const it of items) {
      seq++
      db.run('INSERT INTO transcript(agent_id, seq, at, role, text, tool_name) VALUES (:agentId, :seq, :at, :role, :text, :tool)', {
        agentId,
        seq,
        at,
        role: it.role,
        text: redactor.string(it.text).slice(0, TRANSCRIPT_TEXT_MAX),
        tool: it.toolName,
      })
    }
    this.core.bus.publish({ type: 'agent.transcript', agentId, lastSeq: seq })
  }

  /**
   * Reads new lines of Claude Code's transcript file (JSONL) into the transcript table, adds their cost, and checks
   * API error lines for login/usage problems. Returns true when an account problem was handled.
   */
  ingestTranscript(agentId: string): boolean {
    const r = this.row(agentId)
    const path = r.transcript_path ? String(r.transcript_path) : null
    if (!path || !existsSync(path)) return false
    const offset = Number(r.transcript_offset)
    const size = statSync(path).size
    // nothing new since a read that found no whole line
    if (size <= offset || this.unfinished.get(agentId) === size) return false
    let buf = Buffer.alloc(Math.min(size - offset, TRANSCRIPT_READ_MAX))
    const fd = openSync(path, 'r')
    try {
      readSync(fd, buf, 0, buf.length, offset)
      if (!buf.includes(0x0a) && offset + buf.length < size) {
        // one line longer than the window: find its end
        const chunk = Buffer.alloc(TRANSCRIPT_READ_MAX)
        let end = -1
        for (let at = offset + buf.length; at < size && end < 0; at += chunk.length) {
          const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - at), at)
          const nl = chunk.subarray(0, n).indexOf(0x0a)
          if (nl >= 0) end = at + nl + 1
        }
        if (end >= 0 && end - offset > TRANSCRIPT_LINE_MAX) {
          this.core.log.warn('skipped a huge transcript line', { agentId, bytes: end - offset })
          this.core.db.run('UPDATE agents SET transcript_offset = :o WHERE id = :id', { id: agentId, o: end })
          return false
        }
        if (end >= 0) {
          buf = Buffer.alloc(end - offset)
          readSync(fd, buf, 0, buf.length, offset)
        }
      }
    } finally {
      closeSync(fd)
    }
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0) {
      this.unfinished.set(agentId, size)
      return false
    }
    this.unfinished.delete(agentId)
    const text = buf.subarray(0, lastNl + 1).toString('utf8')
    this.core.db.run('UPDATE agents SET transcript_offset = :o WHERE id = :id', { id: agentId, o: offset + lastNl + 1 })
    const items: Omit<TranscriptItem, 'seq' | 'at'>[] = []
    let cost = 0
    let problem: AccountProblem | null = null
    let title: string | null = null
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let o: ClaudeLine
      try {
        o = JSON.parse(line) as ClaudeLine
      } catch {
        continue
      }
      title = titleOf(o) ?? title
      const parsed = parseClaudeLine(o)
      items.push(...parsed.items)
      cost += this.newCostOf(agentId, o)
      // only the CLI's own API error lines: the agent's replies can talk about logins and limits freely
      if (o.type === 'assistant' && o.isApiErrorMessage === true) {
        const t = parsed.items.filter((i) => i.role === 'assistant').map((i) => i.text).join('\n')
        problem = detectAccountProblem(t) ?? problem
      }
    }
    this.addTranscript(agentId, items)
    if (title) this.takeTitle(agentId, title)
    if (cost > 0) this.addCost(agentId, cost)
    if (problem) {
      this.accountProblem(agentId, problem)
      return true
    }
    return false
  }

  /** the cost a line adds: one API message is written as several lines, each with the usage of the whole message */
  private newCostOf(agentId: string, o: ClaudeLine): number {
    const usd = this.costOf(o)
    const id = o.message?.id
    if (!usd || !id) return usd
    const last = this.lastCost.get(agentId)
    this.lastCost.set(agentId, { id, usd })
    return last?.id === id ? Math.max(0, usd - last.usd) : usd
  }

  private costOf(o: ClaudeLine): number {
    const u = o.message?.usage
    const model = o.message?.model
    if (!u || !model) return 0
    const key = Object.keys(this.core.config.prices)
      .filter((k) => model.startsWith(k))
      .sort((a, b) => b.length - a.length)[0]
    if (!key) return 0
    const p = this.core.config.prices[key]!
    // prompt caching: reads and writes have their own prices (default 0.1x and 1.25x the input price)
    const read = p.cacheReadPerMTok ?? p.inputPerMTok * CACHE_READ_FACTOR
    const write = p.cacheWritePerMTok ?? p.inputPerMTok * CACHE_WRITE_FACTOR
    return (
      ((u.input_tokens ?? 0) * p.inputPerMTok + (u.cache_creation_input_tokens ?? 0) * write + (u.cache_read_input_tokens ?? 0) * read + (u.output_tokens ?? 0) * p.outputPerMTok) /
      1e6
    )
  }

  private addCost(agentId: string, usd: number): void {
    const day = iso(this.core.clock.now()).slice(0, 10)
    this.core.db.run(
      `UPDATE agents SET cost_usd_today = CASE WHEN cost_day = :day THEN cost_usd_today + :usd ELSE :usd END, cost_day = :day WHERE id = :id`,
      { id: agentId, usd, day },
    )
    const a = this.get(agentId)
    const budget = a.limits.dailyBudgetUsd ?? this.core.config.defaultDailyBudgetUsd
    if (budget !== null && a.costUsdToday >= budget && !isTerminal(a.state)) {
      void this.stopAgent(agentId, { state: 'failed', reason: 'budget', detail: `spent $${a.costUsdToday.toFixed(2)} today; the budget is $${budget}` })
    }
  }

  /** pause the queue, tell the owner once, park the agent so it resumes after the reset */
  accountProblem(agentId: string, p: AccountProblem): void {
    const { inbox, queue } = this.d
    const now = this.core.clock.now()
    const resetAt = p.kind === 'usage_limit' ? (p.resetAt ?? now + DEFAULT_USAGE_RETRY_MS) : null
    queue.pause(p.kind, resetAt)
    if (!inbox.hasOpen(p.kind)) {
      inbox.create({
        kind: p.kind,
        title: p.kind === 'login_expired' ? 'The agent CLI is logged out' : 'Usage limit reached',
        body:
          p.kind === 'login_expired'
            ? 'Log the CLI in again on the server (claude /login), then resume the queue.'
            : `The queue is paused and resumes on its own at ${iso(resetAt!)}.`,
        agentId,
      })
    }
    const a = this.get(agentId)
    if (!isTerminal(a.state)) {
      this.core.db.run('UPDATE agents SET resume_pending = 1 WHERE id = :id', { id: agentId })
      this.setState(agentId, 'interrupted', p.kind, p.kind === 'usage_limit' ? `resumes after ${iso(resetAt!)}` : 'resumes after login')
      const procId = this.row(agentId).proc_id
      if (procId) void this.d.daemon.request('signal', { procId: String(procId), signal: 'SIGTERM', graceMs: 5000 }).catch(() => undefined)
    }
  }

  /** every parked agent (usage limit, logout, reboot mid-task), whatever paused the queue */
  private async resumeParked(): Promise<void> {
    const ids = this.core.db.all<{ id: string; state_reason: string | null }>(`SELECT id, state_reason FROM agents WHERE state = 'interrupted' AND resume_pending = 1 ORDER BY id`)
    for (const { id, state_reason } of ids) {
      const note =
        state_reason === 'reboot'
          ? 'The server restarted while you were working (reboot). Your session was resumed: check where you were and continue the task.'
          : 'The account problem that stopped you (usage limit or login) is over. Continue the task where you left off.'
      await this.locks
        .run(id, async () => {
          if (Number(this.row(id).resume_pending) === 1) await this.resumeParkedLocked(id, note)
        })
        .catch((e) => this.core.log.warn('resume of a parked agent failed', { agentId: id, error: e }))
    }
  }

  // ---- limits --------------------------------------------------------------------------------------------------

  /** wall time, stuck detector, day rollover of the budget */
  async tickLimits(now: number): Promise<void> {
    const rows = this.core.db.all(`SELECT * FROM agents WHERE state NOT IN ('done','failed','interrupted')`)
    for (const r of rows) {
      const a = this.toAgent(r)
      const started = Date.parse(String(r.started_at))
      // working time only: an interactive agent idling at its prompt for hours is not over its wall time
      const workMs = Number(r.work_ms) + (WORKING.includes(a.state) && r.active_since ? now - Date.parse(String(r.active_since)) : 0)
      if (workMs > a.limits.wallTimeMin * 60_000) {
        await this.stopAgent(a.id, { state: 'failed', reason: 'wall_time', detail: `worked longer than ${a.limits.wallTimeMin} minutes` })
        continue
      }
      if (a.state === 'busy' || a.state === 'compacting') {
        const last = a.lastEventAt ? Date.parse(a.lastEventAt) : started
        const stuckMs = a.limits.stuckAfterMin * 60_000
        let quiet = now - last
        if (quiet >= stuckMs) {
          // it may be waiting for a subagent that is at work: what that one writes is a sign of life too
          this.refreshSubagents(a.id)
          quiet = Math.min(quiet, Math.max(0, now - (this.subagents.activeAt(a.id) ?? last)))
        }
        if (quiet >= 2 * stuckMs) {
          await this.stopAgent(a.id, { state: 'failed', reason: 'stuck', detail: `no hook event for ${Math.round(quiet / 60_000)} minutes` })
        } else if (quiet >= stuckMs && Number(r.stuck_notified) === 0) {
          this.core.db.run('UPDATE agents SET stuck_notified = 1 WHERE id = :id', { id: a.id })
          this.d.inbox.create({
            kind: 'stuck',
            title: `${a.name} looks stuck`,
            body: `No hook event for ${Math.round(quiet / 60_000)} minutes. It is stopped at ${a.limits.stuckAfterMin * 2} minutes.`,
            agentId: a.id,
          })
        }
      }
    }
    const day = iso(now).slice(0, 10)
    this.core.db.run('UPDATE agents SET cost_usd_today = 0, cost_day = :day WHERE cost_day IS NOT NULL AND cost_day <> :day', { day })
  }

  /** terminal logs: older generations of live agents, and every log of agents ended longer ago than the retention */
  pruneLogs(now: number): void {
    const cutoff = iso(now - this.core.config.worktreeRetentionDays * 86_400_000)
    const root = join(this.core.config.dataDir, 'agents')
    if (!existsSync(root)) return
    for (const id of readdirSync(root)) {
      const r = this.core.db.get<{ proc_id: string | null; generation: number; ended_at: string | null }>('SELECT proc_id, generation, ended_at FROM agents WHERE id = :id', { id })
      if (!r) continue
      const old = r.ended_at !== null && r.ended_at < cutoff && !r.proc_id
      const keep = r.proc_id ? `term-${String(r.proc_id).slice(id.length + 1)}.log` : null
      for (const f of readdirSync(join(root, id))) {
        if (!/^term-g\d+\.log$/.test(f) || f === keep) continue
        const gen = Number(f.slice(6, -4))
        if (old || gen < Number(r.generation)) rmSync(join(root, id, f), { force: true })
      }
    }
  }
}

/** text safe inside a bracketed paste: no ESC or other control characters except newline and tab */
export function pasteSafe(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
}

const CACHE_WRITE_FACTOR = 1.25
const CACHE_READ_FACTOR = 0.1

/** Claude Code's folder for a cwd under its projects dir: every character but letters and digits becomes '-' */
export const claudeSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')

/**
 * Puts a Claude Code session file where `claude --resume` run in cwd looks for it (<projects>/<slug(cwd)>/<id>.jsonl),
 * copying it there unless it is there already. Returns the file and its size now.
 */
function placeTranscript(projectsDir: string, from: string, cwd: string, sessionId: string): { path: string; size: number } {
  const dir = join(projectsDir, claudeSlug(cwd))
  const path = join(dir, `${sessionId}.jsonl`)
  if (!existsSync(path)) {
    if (!existsSync(from)) throw new PrincipiaError('not_found', 'the session file is gone')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    copyFileSync(from, path)
  }
  return { path, size: statSync(path).size }
}

function defaultName(prompt: string): string {
  const { text, images } = splitImages(prompt)
  const words = (text || (images.length ? 'A picture' : '')).replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ')
  return (words.length > 60 ? `${words.slice(0, 57)}...` : words) || 'agent'
}

// ---- Claude Code transcript lines ---------------------------------------------------------------------------------

interface ClaudeBlock {
  type?: string
  text?: string
  name?: string
  input?: unknown
  content?: unknown
}
interface ClaudeLine {
  type?: string
  aiTitle?: unknown
  isApiErrorMessage?: boolean
  message?: {
    id?: string
    role?: string
    model?: string
    content?: string | ClaudeBlock[]
    usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }
  }
}

const clip = (s: string, n = 4000): string => (s.length > n ? `${s.slice(0, n)}…` : s)

/** Claude Code labels a message of several lines as pasted (that is how typeInto sends it): the message without it. */
export function unwrapPaste(text: string): string {
  const t = text.trim()
  const open = /^<pasted_content id="([\w-]{1,40})">/.exec(t)
  if (!open) return text
  const close = `</pasted_content id="${open[1]}">`
  const body = t.slice(open[0].length)
  // only when it is around the whole message: a label inside is something the owner pasted in the terminal
  return body.endsWith(close) && body.split(close).length === 2 ? body.slice(0, -close.length).trim() : text
}

/** the title Claude Code writes for its session (again and again: the last one counts) */
const titleOf = (o: ClaudeLine): string | null => (o.type === 'ai-title' && typeof o.aiTitle === 'string' ? o.aiTitle.trim() || null : null)

async function lastTitle(path: string): Promise<string | null> {
  let title: string | null = null
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line.includes('"ai-title"')) continue
    try {
      title = titleOf(JSON.parse(line) as ClaudeLine) ?? title
    } catch {
      // cut or damaged line
    }
  }
  return title
}

export function parseClaudeLine(o: ClaudeLine): { items: Omit<TranscriptItem, 'seq' | 'at'>[] } {
  const items: Omit<TranscriptItem, 'seq' | 'at'>[] = []
  if (o.type !== 'user' && o.type !== 'assistant') return { items }
  const c = o.message?.content
  if (typeof c === 'string') {
    items.push({ role: o.type, text: o.type === 'user' ? unwrapPaste(c) : c, toolName: null })
    return { items }
  }
  for (const b of c ?? []) {
    if (b.type === 'text' && b.text) items.push({ role: o.type, text: o.type === 'user' ? unwrapPaste(b.text) : b.text, toolName: null })
    else if (b.type === 'tool_use') items.push({ role: 'tool_use', text: clip(JSON.stringify(b.input ?? null), 2000), toolName: b.name ?? null })
    else if (b.type === 'tool_result') {
      const t = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? (b.content as ClaudeBlock[]).map((x) => x.text ?? '').join('\n') : ''
      items.push({ role: 'tool_result', text: clip(t), toolName: null })
    }
  }
  return { items }
}

/** Claude Code runs hook commands through a shell: a hook binary path with spaces (the Mac app's) is quoted. */
export function shellWord(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

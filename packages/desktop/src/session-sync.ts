/**
 * The Mac's Claude Code and Codex sessions, sent to the VM as text digests (docs/SESSIONS.md, "Other machines"), so
 * the owner can search and continue them from the phone.
 *
 *   worker  (session-worker.ts, a worker thread of the main process): lists ~/.claude/projects and ~/.codex, parses
 *           the files whose (mtime, size) changed since it last looked (memo file), and yields digests of the sessions
 *           the server does not hold at that updatedAt, newest first, in batches under the relay's frame cap
 *   main    (session-sync-host.ts): the schedule (on start, then every 10 minutes) and the status line
 *   page    (packages/web lib/macSessions.tsx): holds the VM's relay tunnel and runs session.import.state and
 *           session.import for the main process; nothing else goes through that door
 *
 * Everything here is pure or takes its side effects as arguments, so it is tested without Electron.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { toDigest, type ParsedSession, type SessionFile } from '@principia/server/sessions'

export type SessionDigest = ReturnType<typeof toDigest>

/** = @principia/protocol SESSION_DIGEST_MAX_CHARS (the desktop package does not link the protocol itself) */
export const SESSION_DIGEST_MAX_CHARS = 200_000
/** session.import takes at most this many items (protocol commands.ts) */
export const BATCH_MAX_ITEMS = 200
/** one session.import's JSON: the relay tunnel caps a frame at 1 MB, after encryption and base64 */
export const BATCH_MAX_BYTES = 600_000
/** SessionDigest.messages max */
const DIGEST_MAX_MESSAGES = 5000
/** what one command's envelope costs around the items ({"cmd":…,"args":{"machine":…,"items":[…]},…}) */
const ENVELOPE_BYTES = 512
export const SYNC_INTERVAL_MS = 10 * 60_000
/** after a failed sync (VM offline, page reloading) */
export const SYNC_RETRY_MS = 2 * 60_000
/** after the page says the VM tunnel is there: let the app settle first */
export const SYNC_FIRST_DELAY_MS = 5_000
/** the machine the sessions appear under on the server */
export const MACHINE = 'Mac'

/** Sessions run in these folders are throwaway (scripts, tests, agents' scratch dirs): never sent. */
export const TEMP_ROOTS = ['/private/tmp', '/tmp', '/private/var/folders', '/var/folders']

export function isUnder(path: string, root: string): boolean {
  const r = root.replace(/\/+$/, '')
  return path === r || path.startsWith(`${r}/`)
}

/** Why a session is not sent: run in a temp dir, or by the app's own server ("This Mac") in its worktrees. */
export function skipReason(cwd: string | null, exclude: readonly string[]): 'temp' | 'excluded' | null {
  if (!cwd) return null
  if (TEMP_ROOTS.some((r) => isUnder(cwd, r))) return 'temp'
  if (exclude.some((r) => isUnder(cwd, r))) return 'excluded'
  return null
}

/** true when the server holds nothing for the session, or holds it at another updatedAt */
export function differs(updatedAt: string, held: string | undefined): boolean {
  if (held === undefined) return true
  const a = Date.parse(updatedAt)
  const b = Date.parse(held)
  return Number.isFinite(a) && Number.isFinite(b) ? a !== b : updatedAt !== held
}

// ---- the memo: what each file held when it was last parsed ------------------------------------------------------

export interface FileMemo {
  mtimeMs: number
  size: number
  /** null: no conversation in it */
  sessionId: string | null
  updatedAt: string | null
  skip?: string
}
export type Memo = Record<string, FileMemo>

export function loadMemo(file: string): Memo {
  try {
    if (!existsSync(file)) return {}
    const o = JSON.parse(readFileSync(file, 'utf8')) as { v?: number; files?: Memo }
    return o.v === 1 && o.files && typeof o.files === 'object' ? o.files : {}
  } catch {
    return {}
  }
}

export function saveMemo(file: string, memo: Memo): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify({ v: 1, files: memo }), { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

const freshMemo = (m: FileMemo | undefined, f: SessionFile): FileMemo | null => (m && m.mtimeMs === f.mtimeMs && m.size === f.size ? m : null)

// ---- digests -------------------------------------------------------------------------------------------------

export const digestBytes = (d: SessionDigest): number => Buffer.byteLength(JSON.stringify(d), 'utf8')

/**
 * The session's digest, made to fit maxBytes of JSON (non-Latin text and JSON escapes make a 200k-char digest
 * bigger than 600 KB): the newest text is kept and the oldest dropped. null when the server would refuse it.
 */
export function fitDigest(s: ParsedSession, repo: string | null, maxBytes: number, maxChars = SESSION_DIGEST_MAX_CHARS): SessionDigest | null {
  if (!s.sessionId || s.sessionId.length > 200) return null
  let chars = maxChars
  for (;;) {
    const d = toDigest(s, repo, chars)
    if (d.cwd && d.cwd.length > 4096) d.cwd = d.cwd.slice(0, 4096)
    if (d.repo && d.repo.length > 500) d.repo = null
    if (d.messages.length > DIGEST_MAX_MESSAGES) d.messages = [d.messages[0]!, ...d.messages.slice(-(DIGEST_MAX_MESSAGES - 1))]
    const bytes = digestBytes(d)
    if (bytes <= maxBytes || chars <= 1000) return d
    chars = Math.max(1000, Math.floor((chars * maxBytes * 0.9) / bytes))
  }
}

export interface ChangedOptions {
  files: SessionFile[]
  /** updated in place: what each file held */
  memo: Memo
  /** session.import.state: sessionId -> updatedAt the server holds */
  held: Record<string, string>
  parse(f: SessionFile): Promise<ParsedSession | null>
  repoOf(cwd: string | null): Promise<string | null>
  /** folders whose sessions are never sent (besides the temp dirs) */
  exclude: readonly string[]
  maxDigestBytes?: number
}

/**
 * The digests of the sessions the server lacks or holds at another updatedAt, newest file first. A file whose
 * (mtime, size) is in the memo and whose session the server holds at that updatedAt is not read again. When two
 * files carry the same session id, only the newest one's is sent.
 */
export async function* changedDigests(o: ChangedOptions): AsyncGenerator<SessionDigest> {
  const files = [...o.files].sort((a, b) => b.mtimeMs - a.mtimeMs)
  const live = new Set(files.map((f) => f.path))
  for (const k of Object.keys(o.memo)) if (!live.has(k)) delete o.memo[k]
  const time = (s: string | null) => (s ? Date.parse(s) : Number.NaN)
  // the newest updatedAt known for each session id (from the memo, then from what this pass reads)
  const newest = new Map<string, number>()
  const note = (id: string, at: number) => {
    if (Number.isFinite(at) && !(at <= (newest.get(id) ?? -Infinity))) newest.set(id, at)
  }
  for (const f of files) {
    const m = freshMemo(o.memo[f.path], f)
    if (m?.sessionId && !m.skip) note(m.sessionId, time(m.updatedAt))
  }
  const stale = (id: string, at: number) => (newest.get(id) ?? -Infinity) > at
  const sent = new Set<string>()
  for (const f of files) {
    const m = freshMemo(o.memo[f.path], f)
    if (m && (m.skip || !m.sessionId)) continue
    if (m && m.sessionId && m.updatedAt && (!differs(m.updatedAt, o.held[m.sessionId]) || stale(m.sessionId, time(m.updatedAt)))) continue
    let s: ParsedSession | null = null
    try {
      s = await o.parse(f)
    } catch {
      s = null
    }
    const updatedAt = s ? (s.updatedAt ?? s.startedAt ?? new Date(0).toISOString()) : null
    const skip = s ? skipReason(s.cwd, o.exclude) : 'empty'
    o.memo[f.path] = { mtimeMs: f.mtimeMs, size: f.size, sessionId: s?.sessionId ?? null, updatedAt, ...(skip ? { skip } : {}) }
    if (!s || skip || !updatedAt) continue
    const at = time(updatedAt)
    if (sent.has(s.sessionId) || stale(s.sessionId, at)) continue
    note(s.sessionId, at)
    if (!differs(updatedAt, o.held[s.sessionId])) continue
    const d = fitDigest(s, await o.repoOf(s.cwd), o.maxDigestBytes ?? BATCH_MAX_BYTES - ENVELOPE_BYTES)
    if (!d) continue
    sent.add(s.sessionId)
    yield d
  }
}

/** Groups digests into session.import batches: at most maxItems, and under maxBytes of JSON with the envelope. */
export async function* batches(src: AsyncIterable<SessionDigest>, caps: { maxBytes?: number; maxItems?: number } = {}): AsyncGenerator<SessionDigest[]> {
  const maxBytes = caps.maxBytes ?? BATCH_MAX_BYTES
  const maxItems = caps.maxItems ?? BATCH_MAX_ITEMS
  let cur: SessionDigest[] = []
  let bytes = ENVELOPE_BYTES
  for await (const d of src) {
    const b = digestBytes(d) + 1
    if (cur.length && (bytes + b > maxBytes || cur.length >= maxItems)) {
      yield cur
      cur = []
      bytes = ENVELOPE_BYTES
    }
    cur.push(d)
    bytes += b
  }
  if (cur.length) yield cur
}

// ---- the worker's messages (session-worker.ts) -------------------------------------------------------------

export interface WorkerStart {
  claudeProjectsDir: string | null
  codexHome: string | null
  memoFile: string
  held: Record<string, string>
  exclude: string[]
  /** null: no git on this Mac (repo left out) */
  gitBin: string | null
}

export type WorkerMsg = { t: 'batch'; items: unknown[] } | { t: 'done'; files: number } | { t: 'error'; message: string }

// ---- one sync, and the schedule ------------------------------------------------------------------------------

export interface SyncStatus {
  running: boolean
  /** the last sync that finished */
  lastSyncAt: string | null
  /** sessions the server holds from this Mac after it */
  sessions: number | null
  /** sent in the sync running now (or the last one) */
  sent: number
  error: string | null
}

export type SyncOutcome = 'ok' | 'failed' | 'idle'

export interface SyncDeps {
  /** the page holds the VM tunnel (paired, loaded) */
  ready(): boolean
  /** a command on the VM, through the page */
  call(name: 'session.import.state' | 'session.import', args: Record<string, unknown>): Promise<unknown>
  /** the batches to send, given what the server holds */
  digests(held: Record<string, string>): AsyncIterable<SessionDigest[]>
  onStatus(s: SyncStatus): void
  log(m: string): void
  now?: () => Date
  machine?: string
}

export class SessionSync {
  private st: SyncStatus
  private running = false
  private readonly d: SyncDeps
  constructor(d: SyncDeps, initial: Pick<SyncStatus, 'lastSyncAt' | 'sessions'> = { lastSyncAt: null, sessions: null }) {
    this.d = d
    this.st = { running: false, sent: 0, error: null, ...initial }
  }
  status(): SyncStatus {
    return { ...this.st }
  }
  private set(p: Partial<SyncStatus>): void {
    this.st = { ...this.st, ...p }
    this.d.onStatus(this.status())
  }
  async run(): Promise<SyncOutcome> {
    if (this.running || !this.d.ready()) return 'idle'
    this.running = true
    const machine = this.d.machine ?? MACHINE
    const started = Date.now()
    this.set({ running: true, sent: 0, error: null })
    try {
      const state = (await this.d.call('session.import.state', { machine })) as { items?: Record<string, string> }
      const held = { ...(state?.items ?? {}) }
      const ids = new Set(Object.keys(held))
      let sent = 0
      for await (const items of this.d.digests(held)) {
        await this.d.call('session.import', { machine, items })
        for (const it of items) ids.add(it.sessionId)
        sent += items.length
        this.set({ sent, sessions: ids.size })
      }
      this.set({ running: false, lastSyncAt: (this.d.now?.() ?? new Date()).toISOString(), sessions: ids.size, sent })
      this.d.log(`sessions: synced, ${sent} sent, ${ids.size} on the server (${Math.round((Date.now() - started) / 1000)} s)`)
      return 'ok'
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      this.set({ running: false, error: msg })
      this.d.log(`sessions: sync failed: ${msg}`)
      return 'failed'
    } finally {
      this.running = false
    }
  }
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
}

/**
 * Runs `run` when kicked and then every intervalMs (retryMs after a failure). 'idle' (the page has no tunnel yet)
 * waits for the next kick. Never two runs at once.
 */
export class SyncSchedule {
  private timer: unknown = null
  private busy = false
  private stopped = false
  private readonly t: Timers
  private readonly o: { run: () => Promise<SyncOutcome>; intervalMs?: number; retryMs?: number; timers?: Timers }
  constructor(o: { run: () => Promise<SyncOutcome>; intervalMs?: number; retryMs?: number; timers?: Timers }) {
    this.o = o
    this.t = o.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }
  }
  /** run in delayMs (sooner than what was planned); a no-op while a run is going */
  kick(delayMs = 0): void {
    if (this.stopped || this.busy) return
    this.plan(delayMs)
  }
  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.t.clearTimeout(this.timer)
    this.timer = null
  }
  get pending(): boolean {
    return this.timer !== null
  }
  private plan(ms: number): void {
    if (this.timer !== null) this.t.clearTimeout(this.timer)
    this.timer = this.t.setTimeout(() => void this.fire(), ms)
  }
  private async fire(): Promise<void> {
    this.timer = null
    if (this.stopped || this.busy) return
    this.busy = true
    let out: SyncOutcome = 'failed'
    try {
      out = await this.o.run()
    } catch {
      out = 'failed'
    } finally {
      this.busy = false
    }
    if (this.stopped || out === 'idle') return
    this.plan(out === 'ok' ? (this.o.intervalMs ?? SYNC_INTERVAL_MS) : (this.o.retryMs ?? SYNC_RETRY_MS))
  }
}

/**
 * CLI-FIRST.md §13.3: the session daemon's wire protocol, shared by the daemon (src/daemon/main.ts) and the app's
 * client (src/main/host/daemonClient.ts). No Electron imports.
 *
 * Unix socket `<userData>/run/daemon-v1.sock` (dir 0700, socket 0600; a temp folder named by the userData hash when that
 * path is too long for sun_path). JSON lines. The socket name carries the protocol's MAJOR version: a daemon and an app
 * of the same major always understand each other (new methods are listed in `features`; unknown ones are refused, never
 * guessed). An app of a later major uses another socket name and keeps a client for this one, so an update never kills
 * the sessions an older daemon holds (§13.3.2 "Handover").
 *
 *   client → {t:'hello', proto, minor, app, role}           daemon → {t:'hello', proto, minor, daemon, pid, …} | {t:'refuse', reason}
 *   client → {t:'req', id, m, p}                            daemon → {t:'res', id, ok, r | e}
 *   client → {t:'cast', m, p}   (write, mark: no reply)     daemon → {t:'ev', e:'data'|'exit', …} for attached procs
 */
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

/** MAJOR: the socket name carries it. */
export const DAEMON_PROTO = 1
/** MINOR: additions only (features). */
export const DAEMON_PROTO_MINOR = 1
/**
 * What this build's daemon offers (a client checks before it relies on one).
 * 1.1: `attach-chunks` (attach takes `max`, the rest of a ring comes through `read`, so no reply line nears MAX_LINE)
 * and `release-on-exit` (signal with `release: true`: the process is forgotten once it ends).
 */
export const DAEMON_FEATURES = ['pty', 'pipe', 'hold', 'mark', 'retire', 'input-ring', 'attach-chunks', 'release-on-exit'] as const

/**
 * The most of one ring an attach or read reply carries (UTF-16 units). JSON writes a control character as \u00XX
 * (6 units), so the worst reply line is ~6x this: well under MAX_LINE.
 */
export const ATTACH_CHUNK = 512 * 1024

/** Per process: the output ring (stdout or the pty) holds the last 2 MB (UTF-16 code units, ~bytes for ASCII). */
export const RING_CAP = 2 * 1024 * 1024
/** stderr and what was written to a pipe's stdin (a chat's answers): smaller rings. */
export const SIDE_RING_CAP = 256 * 1024
/**
 * The daemon exits after this long with no app connected and nothing kept for it: no live process, no exited process
 * the app has not released, no hold.
 */
export const IDLE_EXIT_MS = 10 * 60_000
/** a daemon no app ever attached to (each one that came was refused) exits after this, holding nothing */
export const UNUSED_EXIT_MS = 60_000
/** An exited process is kept (exit code, last output) until the app releases it, at most this long. */
export const EXITED_KEEP_MS = 24 * 3600_000
/** A hold (a chat asleep while the app is away) is kept at most this long. */
export const HOLD_KEEP_MS = 7 * 24 * 3600_000
/** One JSON line at most (a pty chunk is far smaller; a hold's meta carries an env). */
export const MAX_LINE = 8 * 1024 * 1024

const SUN_PATH_MAX = 100

export function daemonRunDir(userData: string): string {
  return path.join(userData, 'run')
}

/** `<userData>/run/daemon-v1.sock`, or `$TMPDIR/principia-<hash>/daemon-v1.sock` when that is too long. */
export function daemonSocketPath(userData: string, proto = DAEMON_PROTO, tmp = os.tmpdir()): string {
  const name = `daemon-v${proto}.sock`
  const p = path.join(daemonRunDir(userData), name)
  if (Buffer.byteLength(p) <= SUN_PATH_MAX) return p
  const h = createHash('sha256').update(userData).digest('hex').slice(0, 8)
  return path.join(tmp, `principia-${h}`, name)
}

/** `{pid, version, proto, startedAt}` of the daemon of this data folder (diagnostics; the socket is the truth). */
export function daemonInfoPath(userData: string, proto = DAEMON_PROTO): string {
  return path.join(daemonRunDir(userData), `daemon-v${proto}.json`)
}

/**
 * `<userData>/run/daemon-v1-<pid>.sessions.json` (0600): which sessions a daemon keeps (a live or unreleased process,
 * or a hold) and where it listens, rewritten on every change and removed when it exits. An app that cannot get an
 * answer from a daemon whose pid lives (it is slow, or refuses the app) keeps those sessions as they are instead of
 * giving them up, and takes them back once the daemon answers (CLI-FIRST.md §13.3.2).
 */
export function daemonSessionsPath(userData: string, pid: number, proto = DAEMON_PROTO): string {
  return path.join(daemonRunDir(userData), `daemon-v${proto}-${pid}.sessions.json`)
}
export const DAEMON_SESSIONS_RE = /^daemon-v(\d+)-(\d+)\.sessions\.json$/

/** What a sessions file says. */
export interface DaemonSessionsFile {
  pid: number
  socket: string
  userData: string
  sessions: string[]
}

export type ProcKind = 'pty' | 'pipe'

export interface SpawnSpec {
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
  /** pty only */
  cols?: number
  rows?: number
  name?: string
}

export interface ExitInfo {
  code: number | null
  signal: number | null
  at: string
}

/** A range of a ring: [start, end) in the ring's own monotonic offsets. */
export interface RingRange {
  start: number
  end: number
}

export interface ProcInfo {
  procId: string
  sessionId: string
  kind: ProcKind
  pid: number
  startedAt: string
  /** opaque to the daemon: what the app needs to take the process back (its role in the session) */
  meta: Record<string, unknown>
  exited: ExitInfo | null
  out: RingRange
  err: RingRange
  in: RingRange
  /** the app's last saved position in `out` (its log on disk has everything before it) */
  mark: number
  /**
   * the length in bytes of the app's log on disk at `mark` (null: not told). After an unclean exit the log may hold
   * output past the mark (written, the mark not sent yet): a reattach cuts the log back to this before adding what the
   * process printed since the mark, so no line is in it twice.
   */
  markLog?: number | null
  /** list only: what it was started with (the env too: it never leaves the 0600 socket) */
  spec?: SpawnSpec
}

/** A session the app asked the daemon to keep while it is away (a chat asleep between processes). */
export interface HoldInfo {
  sessionId: string
  meta: Record<string, unknown>
  heldAt: string
}

export interface DaemonHello {
  t: 'hello'
  proto: number
  minor: number
  daemon: string
  pid: number
  startedAt: string
  userData: string
  features: string[]
  /** the oldest client major this daemon still serves */
  minClientProto: number
  retiring: boolean
}

export interface DaemonStatus {
  version: string
  proto: number
  minor: number
  pid: number
  startedAt: string
  userData: string
  clients: number
  retiring: boolean
  idleSince: string | null
  procs: { procId: string; sessionId: string; kind: ProcKind; pid: number; live: boolean; startedAt: string }[]
  holds: string[]
}

export interface AttachResult {
  info: ProcInfo
  out: { start: number; data: string }
  err: { start: number; data: string }
  in: { start: number; data: string }
}

export type ClientMsg =
  | { t: 'hello'; proto: number; minor: number; app: string; role: 'app' | 'probe' }
  | { t: 'req'; id: number; m: string; p?: Record<string, unknown> }
  | { t: 'cast'; m: string; p?: Record<string, unknown> }

export type DaemonEvent =
  | { t: 'ev'; e: 'data'; proc: string; s: 'o' | 'e'; at: number; d: string }
  | { t: 'ev'; e: 'exit'; proc: string; code: number | null; signal: number | null }

export type DaemonMsg = DaemonHello | { t: 'refuse'; reason: string } | { t: 'res'; id: number; ok: true; r: unknown } | { t: 'res'; id: number; ok: false; e: { code: string; message: string } } | DaemonEvent

/** Splits a byte stream into JSON lines; a line over MAX_LINE closes the stream (onTooLong). */
export class LineReader {
  private buf = ''
  constructor(
    private onLine: (o: unknown) => void,
    private onTooLong: () => void = () => undefined,
    private max = MAX_LINE
  ) {}
  push(chunk: string): void {
    this.buf += chunk
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      if (!line.trim()) continue
      let o: unknown
      try {
        o = JSON.parse(line)
      } catch {
        continue
      }
      this.onLine(o)
    }
    if (this.buf.length > this.max) {
      this.buf = ''
      this.onTooLong()
    }
  }
}

export const encode = (o: unknown): string => `${JSON.stringify(o)}\n`

/** Signal numbers <-> names for the ones the app sends. */
export const SIGNALS: Record<string, NodeJS.Signals> = { SIGHUP: 'SIGHUP', SIGINT: 'SIGINT', SIGTERM: 'SIGTERM', SIGKILL: 'SIGKILL', SIGQUIT: 'SIGQUIT', SIGUSR1: 'SIGUSR1', SIGUSR2: 'SIGUSR2', SIGWINCH: 'SIGWINCH', SIGCONT: 'SIGCONT', SIGSTOP: 'SIGSTOP' }

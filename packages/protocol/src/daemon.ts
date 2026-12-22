/**
 * The session daemon's socket protocol (packages/daemon <-> its client in packages/server). The daemon is a separate
 * process (its own systemd unit) that owns the PTYs of claude/codex, so agents survive principiad crashing,
 * restarting and upgrading. Kept from v1 (src/daemon/protocol.ts): JSON lines on a 0600 unix socket whose name
 * carries the protocol MAJOR, monotonic ring offsets, attach-in-chunks, mark, retire/handover, refuse-unknown.
 * Dropped from v1: pipe processes, holds, input rings (v2 agents are PTYs; a sleeping chat is `claude --resume`).
 * Added: a per-process memory cap (systemd-run --scope -p MemoryMax) and OOM reporting.
 *
 *   client -> {t:'hello', proto, minor, client, role}      daemon -> {t:'hello', …} | {t:'refuse', reason}
 *   client -> {t:'req', id, m, p}                          daemon -> {t:'res', id, ok, r | e}
 *   client -> {t:'cast', m, p}   (write, mark: no reply)   daemon -> {t:'ev', e:'data'|'exit', …} for attached procs
 *
 * HANDOVER: an upgraded daemon of the same major is started only after the old one is told `retire`: the old one
 * refuses new spawns but keeps serving and attaching its processes until each has exited and been released, then
 * exits. principiad talks to both meanwhile (list on each, spawn on the new one). A daemon of a NEW major listens on
 * a new socket name, so an old principiad never talks to it by mistake.
 */
import { z } from 'zod'
import { ErrorShape } from './errors.ts'

export const DAEMON_PROTO = 2
export const DAEMON_PROTO_MINOR = 0
export const DAEMON_FEATURES = ['pty', 'mark', 'retire', 'attach-chunks', 'release-on-exit', 'memory-cap'] as const
export type DaemonFeature = (typeof DAEMON_FEATURES)[number]

/** `<runDir>/daemon-v2.sock` (dir 0700, socket 0600). runDir = $PRINCIPIA_RUN_DIR or /run/principia (systemd RuntimeDirectory). */
export const daemonSocketName = (proto: number = DAEMON_PROTO): string => `daemon-v${proto}.sock`

/** Output ring per process (UTF-16 code units, ~bytes for ASCII). Offsets are monotonic over the process's life. */
export const RING_CAP = 2 * 1024 * 1024
/** most of a ring one attach/read reply carries; the rest comes through `read` */
export const ATTACH_CHUNK = 512 * 1024
/** one JSON line at most */
export const MAX_LINE = 8 * 1024 * 1024
/** an exited process is kept (code, last output) until released, at most this long */
export const EXITED_KEEP_MS = 24 * 3600_000

export const ProcId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export const SpawnSpec = z.object({
  /** caller-chosen id (principiad uses the agent id plus a generation suffix) */
  procId: ProcId,
  file: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().min(1),
  /** the full environment (the project's .env included): it never leaves the 0600 socket and is never logged */
  env: z.record(z.string(), z.string()),
  cols: z.number().int().min(10).max(1000).default(120),
  rows: z.number().int().min(5).max(500).default(40),
  /** run inside `systemd-run --user --scope -p MemoryMax=<n>M` (Linux with systemd); null = no cap */
  memoryMaxMb: z.number().int().min(64).nullable().default(null),
  /** opaque to the daemon: what principiad needs to take the process back after its own restart */
  meta: z.record(z.string(), z.unknown()).default({}),
})
export type SpawnSpec = z.infer<typeof SpawnSpec>

export const ExitInfo = z.object({
  code: z.number().int().nullable(),
  signal: z.number().int().nullable(),
  /** the cgroup's memory.events oom_kill went up: the memory cap killed it */
  oom: z.boolean(),
  at: z.string(),
})
export type ExitInfo = z.infer<typeof ExitInfo>

export const RingRange = z.object({ start: z.number().int().min(0), end: z.number().int().min(0) })
export type RingRange = z.infer<typeof RingRange>

export const ProcInfo = z.object({
  procId: ProcId,
  pid: z.number().int(),
  startedAt: z.string(),
  meta: z.record(z.string(), z.unknown()),
  /** the systemd scope unit when capped, else null */
  scope: z.string().nullable(),
  cols: z.number().int(),
  rows: z.number().int(),
  exited: ExitInfo.nullable(),
  out: RingRange,
  /** principiad's last saved position in `out` (its log on disk has everything before it) */
  mark: z.number().int().min(0),
  /** byte length of principiad's log at `mark` (it cuts its log back to this on reattach so nothing is doubled) */
  markLog: z.number().int().min(0).nullable(),
})
export type ProcInfo = z.infer<typeof ProcInfo>

export const DaemonHello = z.object({
  t: z.literal('hello'),
  proto: z.number().int(),
  minor: z.number().int(),
  daemon: z.string(),
  pid: z.number().int(),
  startedAt: z.string(),
  features: z.array(z.string()),
  retiring: z.boolean(),
})
export type DaemonHello = z.infer<typeof DaemonHello>

export const DaemonStatus = z.object({
  version: z.string(),
  proto: z.number().int(),
  minor: z.number().int(),
  pid: z.number().int(),
  startedAt: z.string(),
  clients: z.number().int(),
  retiring: z.boolean(),
  procs: z.array(z.object({ procId: ProcId, pid: z.number().int(), live: z.boolean(), startedAt: z.string() })),
})
export type DaemonStatus = z.infer<typeof DaemonStatus>

export const Chunk = z.object({ start: z.number().int().min(0), data: z.string() })

/** Every method: its params and its result. Unknown methods are refused (`unknown_command`), never guessed. */
export const DAEMON_METHODS = {
  status: { params: z.object({}), result: DaemonStatus },
  spawn: { params: SpawnSpec, result: ProcInfo },
  list: { params: z.object({}), result: z.object({ procs: z.array(ProcInfo) }) },
  /** subscribes this connection to the proc's data/exit events and returns up to `max` of the ring from `from` */
  attach: {
    params: z.object({ procId: ProcId, from: z.number().int().min(0).default(0), max: z.number().int().min(1).max(ATTACH_CHUNK).default(ATTACH_CHUNK) }),
    result: z.object({ info: ProcInfo, out: Chunk }),
  },
  read: {
    params: z.object({ procId: ProcId, from: z.number().int().min(0), max: z.number().int().min(1).max(ATTACH_CHUNK).default(ATTACH_CHUNK) }),
    result: Chunk,
  },
  detach: { params: z.object({ procId: ProcId }), result: z.object({ ok: z.literal(true) }) },
  /** cast (no reply) */
  write: { params: z.object({ procId: ProcId, data: z.string() }), result: z.null() },
  resize: { params: z.object({ procId: ProcId, cols: z.number().int().min(10).max(1000), rows: z.number().int().min(5).max(500) }), result: z.object({ ok: z.literal(true) }) },
  /** kill: SIGTERM, then SIGKILL after graceMs; release: forget it once it ends */
  signal: {
    params: z.object({
      procId: ProcId,
      signal: z.enum(['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGHUP']),
      graceMs: z.number().int().min(0).max(60_000).default(5000),
      release: z.boolean().default(false),
    }),
    result: z.object({ ok: z.literal(true) }),
  },
  release: { params: z.object({ procId: ProcId }), result: z.object({ ok: z.literal(true) }) },
  /** cast (no reply): principiad saved the ring up to `offset`, its log is `log` bytes long */
  mark: { params: z.object({ procId: ProcId, offset: z.number().int().min(0), log: z.number().int().min(0).optional() }), result: z.null() },
  meta: { params: z.object({ procId: ProcId, meta: z.record(z.string(), z.unknown()) }), result: z.object({ ok: z.literal(true) }) },
  /** handover: refuse new spawns, keep serving, exit when nothing is left */
  retire: { params: z.object({}), result: z.object({ ok: z.literal(true), procs: z.number().int() }) },
  /** stop the daemon; kill=false refuses while live processes exist */
  shutdown: { params: z.object({ kill: z.boolean().default(false) }), result: z.object({ ok: z.literal(true) }) },
} as const
export type DaemonMethod = keyof typeof DAEMON_METHODS
export const DAEMON_CASTS: readonly DaemonMethod[] = ['write', 'mark']

export const DaemonClientMsg = z.discriminatedUnion('t', [
  z.object({ t: z.literal('hello'), proto: z.number().int(), minor: z.number().int(), client: z.string(), role: z.enum(['server', 'probe']) }),
  z.object({ t: z.literal('req'), id: z.number().int(), m: z.string(), p: z.unknown().optional() }),
  z.object({ t: z.literal('cast'), m: z.string(), p: z.unknown().optional() }),
])
export type DaemonClientMsg = z.infer<typeof DaemonClientMsg>

export const DaemonEvent = z.discriminatedUnion('e', [
  z.object({ t: z.literal('ev'), e: z.literal('data'), proc: ProcId, start: z.number().int().min(0), d: z.string() }),
  z.object({ t: z.literal('ev'), e: z.literal('exit'), proc: ProcId, exit: ExitInfo }),
])
export type DaemonEvent = z.infer<typeof DaemonEvent>

export const DaemonServerMsg = z.union([
  DaemonHello,
  z.object({ t: z.literal('refuse'), reason: z.string() }),
  z.object({ t: z.literal('res'), id: z.number().int(), ok: z.literal(true), r: z.unknown() }),
  z.object({ t: z.literal('res'), id: z.number().int(), ok: z.literal(false), e: ErrorShape }),
  DaemonEvent,
])
export type DaemonServerMsg = z.infer<typeof DaemonServerMsg>

export const encodeLine = (o: unknown): string => `${JSON.stringify(o)}\n`

/** Splits a stream into JSON lines; a line over `max` drops the buffer and calls onTooLong (the caller closes). */
export class LineReader {
  private buf = ''
  private readonly onLine: (o: unknown) => void
  private readonly onTooLong: () => void
  private readonly max: number
  constructor(onLine: (o: unknown) => void, onTooLong: () => void = () => undefined, max: number = MAX_LINE) {
    this.onLine = onLine
    this.onTooLong = onTooLong
    this.max = max
  }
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

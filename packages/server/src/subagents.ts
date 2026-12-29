/**
 * The subagents a CLI started inside an agent, read from the files the CLI keeps (never written, never the screen).
 *
 *   Claude Code  <projects>/<project>/<session id>/subagents/agent-<id>.jsonl + agent-<id>.meta.json {agentType,
 *                description, model, spawnDepth, isFork, finished}; `finished: true` is written when it ends and taken
 *                away while it is resumed. A workflow's are in subagents/workflows/<run>/, without `finished`: the
 *                journal.jsonl there says {type:'started'|'result'|'failed', agentId}
 *   Codex        <codex home>/sessions/YYYY/MM/DD/*.jsonl, one file per thread; a subagent's first line names its
 *                parent thread. Turns are task_started / task_complete / turn_aborted events, token_count has the sum
 *
 * refresh() is what hooks and the timer call: it only opens files that may belong to a running subagent. list() reads
 * all of them, in pieces so the server keeps answering. Files are read on from where the last read stopped.
 */
import { closeSync, constants, type Dirent, fstatSync, openSync, readdirSync, readSync, realpathSync, type Stats, statSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import type { Subagent } from '@principia/protocol'
import { iso } from './util.ts'

/** what is needed to know about the agent whose subagents are read */
export interface SubagentOwner {
  id: string
  cli: 'claude' | 'codex'
  sessionId: string | null
  /** Claude Code's session file; the subagents' folder is next to it */
  transcriptPath: string | null
  cwd: string
  sandboxed: boolean
  createdAt: number
  /** its process: null when none runs, else when it was started */
  aliveSince: number | null
}

export interface SubagentList {
  items: Subagent[]
  running: number
  total: number
  tokens: number
}

const CHUNK = 1024 * 1024
/** a longer line (a huge tool output) is skipped */
const LINE_MAX = 8 * CHUNK
/** read at most per refresh; the rest on the next one */
const REFRESH_CHUNKS = 8
const META_MAX = 64 * 1024
const FILES_MAX = 5000
/** message ids remembered per file: one message's lines are next to each other */
const IDS_MAX = 50
/** agents whose files are remembered */
const AGENTS_MAX = 50
const CODEX_DAYS_MAX = 31
const DAY_MS = 86_400_000
/** a codex agent's own thread starts within this of its launch */
const CODEX_START_MS = 5 * 60_000

type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
const time = (v: unknown): number | null => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isNaN(t) ? null : t
}
function parse(text: string): Json | null {
  try {
    return obj(JSON.parse(text))
  } catch {
    return null
  }
}

/** never through a symlink, never waiting on a pipe */
function withFile<T>(path: string, fn: (fd: number, st: Stats) => T): T | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    return st.isFile() ? fn(fd, st) : null
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function statOf(path: string): Stats | null {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

const chunk = Buffer.alloc(CHUNK)

/** Whole lines of a growing file, each once. */
class Lines {
  private offset = 0
  /** inside a line over LINE_MAX: on to its end */
  private skipping = false
  /** the file's size when only a half-written line was left */
  private half = -1
  private readonly path: string
  private readonly onLine: (line: Buffer) => void
  private readonly onReset: () => void
  constructor(path: string, onLine: (line: Buffer) => void, onReset: () => void) {
    this.path = path
    this.onLine = onLine
    this.onReset = onReset
  }

  /** Reads one piece; true when there is more to read. */
  step(): boolean {
    return (
      withFile(this.path, (fd, { size }) => {
        if (size < this.offset) {
          // written anew: start over
          this.offset = 0
          this.skipping = false
          this.half = -1
          this.onReset()
        }
        const left = size - this.offset
        if (left <= 0 || size === this.half) return false
        let buf = chunk.subarray(0, readSync(fd, chunk, 0, Math.min(CHUNK, left), this.offset))
        let last = buf.lastIndexOf(0x0a)
        if (last < 0 && !this.skipping && left > buf.length) {
          buf = Buffer.alloc(Math.min(left, LINE_MAX))
          buf = buf.subarray(0, readSync(fd, buf, 0, buf.length, this.offset))
          last = buf.lastIndexOf(0x0a)
        }
        if (last < 0) {
          if (this.skipping || buf.length >= LINE_MAX) {
            this.skipping = true
            this.offset += buf.length
            return this.offset < size
          }
          this.half = size
          return false
        }
        let at = 0
        if (this.skipping) {
          at = buf.indexOf(0x0a) + 1
          this.skipping = false
        }
        // moved on first: a line that cannot be handled is not read again and again
        this.offset += last + 1
        while (at <= last) {
          const nl = buf.indexOf(0x0a, at)
          if (nl > at) this.onLine(buf.subarray(at, nl))
          at = nl + 1
        }
        return this.offset < size
      }) ?? false
    )
  }

  /** is everything up to this size read (but for a half-written line)? */
  upTo(size: number): boolean {
    return this.offset === size || this.half === size
  }
}

/** One subagent's file and what it says so far. */
abstract class Sub {
  readonly id: string
  readonly path: string
  readonly lines: Lines
  protected readonly redact: (s: string) => string
  startedAt: number | null = null
  lastAt: number | null = null
  model: string | null = null
  tokens = 0
  outputTokens = 0
  toolUses = 0
  now: string | null = null
  /** the file's time and size when last looked at */
  private mtime = 0
  private size = 0

  constructor(id: string, path: string, redact: (s: string) => string) {
    this.id = id
    this.path = path
    this.redact = redact
    this.lines = new Lines(path, (l) => this.line(l), () => this.reset())
  }

  protected reset(): void {
    this.startedAt = this.lastAt = this.model = this.now = null
    this.tokens = this.outputTokens = this.toolUses = 0
  }
  protected abstract line(l: Buffer): void
  /** how the CLI says it ended; null: it did not */
  abstract over(): 'done' | 'stopped' | null
  abstract about(): { name: string; kind: string | null; model: string | null; depth: number }

  protected seen(at: number | null): void {
    if (at === null) return
    this.startedAt ??= at
    this.lastAt = Math.max(this.lastAt ?? 0, at)
  }
  protected tool(name: string, input: unknown): void {
    this.toolUses++
    this.now = step(name, input, this.redact)
  }

  stat(): boolean {
    const st = statOf(this.path)
    if (!st) return false
    this.mtime = st.mtimeMs
    this.size = st.size
    return true
  }
  /** the file's own time until its lines are read */
  activeAt(): number {
    return this.lastAt !== null && this.lines.upTo(this.size) ? this.lastAt : this.mtime
  }
  /** written since then? (asked before reading it) */
  touchedSince(t: number): boolean {
    return this.mtime >= t
  }

  status(aliveSince: number | null): Subagent['status'] {
    // one that was at work in an earlier process of the agent ended with it
    return this.over() ?? (aliveSince !== null && this.activeAt() >= aliveSince ? 'running' : 'stopped')
  }

  view(aliveSince: number | null): Subagent {
    const a = this.about()
    const status = this.status(aliveSince)
    const last = Math.max(this.activeAt(), this.startedAt ?? 0)
    return {
      id: this.id.slice(0, 200),
      name: this.text(a.name, 300) || 'subagent',
      kind: a.kind === null ? null : this.text(a.kind, 100),
      model: a.model === null ? null : this.text(a.model, 200),
      status,
      startedAt: iso(this.startedAt ?? last),
      lastActivityAt: iso(last),
      endedAt: status === 'running' ? null : iso(last),
      tokens: this.tokens,
      outputTokens: this.outputTokens,
      toolUses: this.toolUses,
      now: this.now === null ? null : this.text(this.now, 300),
      depth: Math.max(1, a.depth),
    }
  }
  private text(s: string, max: number): string {
    return oneLine(this.redact(s), max)
  }
}

const oneLine = (s: string, max: number): string => {
  const one = s.slice(0, max * 4).replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** the part of a tool call worth showing, most telling first */
const STEP_FIELDS = ['command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url', 'skill', 'description', 'title', 'prompt', 'message', 'task_name']

/** "Bash pnpm test", "Read agents.ts" */
function step(name: string, input: unknown, redact: (s: string) => string): string {
  const o = obj(input)
  const key = STEP_FIELDS.find((k) => str(o[k]) || Array.isArray(o[k]))
  const v = key ? (Array.isArray(o[key]) ? (o[key] as unknown[]).join(' ') : String(o[key])) : typeof input === 'string' ? input : ''
  // masked before it is cut: half a secret would not be recognised
  const said = redact(v)
  return oneLine(`${name} ${key === 'file_path' || key === 'path' ? basename(said) : said}`, 300)
}

// ---- Claude Code --------------------------------------------------------------------------------------------------

const ASSISTANT = Buffer.from('"type":"assistant"')
const USER = Buffer.from('"type":"user"')
/** the many lines of other kinds that name their kind first */
const TYPE_FIRST = Buffer.from('{"type":"')

class ClaudeSub extends Sub {
  meta: Json = {}
  private metaKey = ''
  private bornAt = 0
  private ids = new Map<string, { tokens: number; output: number }>()
  /** its last line is a finished reply */
  private replied = false
  readonly journal: Journal | null

  constructor(id: string, path: string, redact: (s: string) => string, journal: Journal | null) {
    super(id, path, redact)
    this.journal = journal
  }

  readMeta(): void {
    const path = this.path.replace(/\.jsonl$/, '.meta.json')
    const st = statOf(path)
    const key = st ? `${st.mtimeMs}:${st.size}` : ''
    if (!st || key === this.metaKey || st.size > META_MAX) return
    const meta = parse(withFile(path, (fd, s) => {
      const b = Buffer.alloc(Math.min(s.size, META_MAX))
      return b.toString('utf8', 0, readSync(fd, b, 0, b.length, 0))
    }) ?? '')
    // caught half-written: what was known stands, and it is read again next time
    if (!meta) return
    this.meta = meta
    this.metaKey = key
    this.bornAt ||= statOf(this.path)?.birthtimeMs ?? 0
  }

  protected override reset(): void {
    super.reset()
    this.ids.clear()
    this.replied = false
  }

  protected line(l: Buffer): void {
    const first = l.subarray(0, TYPE_FIRST.length).equals(TYPE_FIRST)
    const head = first ? l.subarray(0, 40) : l
    if (!head.includes(ASSISTANT) && !head.includes(USER)) return
    const o = parse(l.toString('utf8'))
    if (!o || (o.type !== 'assistant' && o.type !== 'user')) return
    const at = time(o.timestamp)
    if (this.meta.isFork === true) {
      // a fork's file starts with a copy of its parent's conversation: not its own time nor tokens
      if (at !== null && at < this.bornAt - 1000) return
      this.startedAt ??= this.bornAt || null
    }
    this.seen(at)
    const m = obj(o.message)
    this.replied = o.type === 'assistant' && (m.stop_reason === 'end_turn' || m.stop_reason === 'stop_sequence')
    if (o.type !== 'assistant') return
    const model = str(m.model)
    if (model && !model.startsWith('<')) this.model = model
    if (m.usage) this.usage(str(m.id), obj(m.usage))
    for (const b of Array.isArray(m.content) ? m.content : []) {
      const c = obj(b)
      if (c.type === 'tool_use') this.tool(str(c.name) ?? 'tool', c.input)
    }
  }

  /** one message is written as several lines that each repeat its usage: the last one counts */
  private usage(id: string | null, u: Json): void {
    const output = num(u.output_tokens)
    const tokens = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens) + output
    const before = id ? this.ids.get(id) : undefined
    this.tokens += tokens - (before?.tokens ?? 0)
    this.outputTokens += output - (before?.output ?? 0)
    if (!id) return
    this.ids.set(id, { tokens, output })
    if (this.ids.size > IDS_MAX) this.ids.delete(this.ids.keys().next().value!)
  }

  /** said by the files next to its own, which need not be opened then */
  ended(): boolean {
    return this.meta.finished === true || (this.journal?.over.has(this.id) ?? false)
  }

  over(): 'done' | null {
    if (this.ended()) return 'done'
    // no meta to ask (an older version, a lost file): a finished reply as its last line
    return !this.metaKey && this.replied ? 'done' : null
  }

  about(): ReturnType<Sub['about']> {
    const kind = str(this.meta.agentType)
    return { name: str(this.meta.description) ?? kind ?? '', kind, model: this.model ?? str(this.meta.model), depth: num(this.meta.spawnDepth) }
  }
}

/** a workflow run's journal: which of its subagents are over */
class Journal {
  readonly over = new Set<string>()
  readonly lines: Lines
  constructor(path: string) {
    this.lines = new Lines(
      path,
      (l) => {
        const o = parse(l.toString('utf8'))
        const id = str(o?.agentId)
        if (!o || !id) return
        if (o.type === 'started') this.over.delete(id)
        else if (o.type === 'result' || o.type === 'failed') this.over.add(id)
      },
      () => this.over.clear(),
    )
  }
}

// ---- Codex --------------------------------------------------------------------------------------------------------

interface CodexThread {
  id: string
  path: string
  parent: string | null
  cwd: string | null
  startedAt: number
  depth: number
  name: string
  role: string | null
  /** lines before this ordinal are a copy of the parent's conversation */
  ownFrom: number
}

const CODEX_LINES = ['"task_started"', '"task_complete"', '"turn_aborted"', '"token_count"', '"turn_context"', '"function_call"', '"custom_tool_call"', '"local_shell_call"'].map((s) => Buffer.from(s))
/** calls that only wait for something started before */
const CODEX_WAITS = new Set(['wait', 'wait_agent', 'sleep', 'write_stdin'])

class CodexSub extends Sub {
  private readonly thread: CodexThread
  private turn: { id: unknown; over: 'done' | 'stopped' | null } | null = null

  constructor(t: CodexThread, redact: (s: string) => string) {
    super(t.id, t.path, redact)
    this.thread = t
    this.startedAt = t.startedAt
  }

  protected override reset(): void {
    super.reset()
    this.turn = null
    this.startedAt = this.thread.startedAt
  }

  protected line(l: Buffer): void {
    // the line's kind is near its start; a tool's output can be long and is not looked through
    const head = l.subarray(0, 400)
    if (!CODEX_LINES.some((k) => head.includes(k))) return
    const o = parse(l.toString('utf8'))
    if (!o || (typeof o.ordinal === 'number' && o.ordinal < this.thread.ownFrom)) return
    const p = obj(o.payload)
    this.seen(time(o.timestamp))
    if (o.type === 'turn_context') this.model = str(p.model) ?? this.model
    else if (o.type === 'event_msg') {
      if (p.type === 'task_started') this.turn = { id: p.turn_id, over: null }
      else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
        if (!this.turn || this.turn.id === p.turn_id) this.turn = { id: p.turn_id, over: p.type === 'task_complete' ? 'done' : 'stopped' }
      } else if (p.type === 'token_count') {
        // the sum so far; its input already includes what came from the cache
        const u = obj(obj(p.info).total_token_usage)
        this.tokens = Math.max(this.tokens, num(u.total_tokens) || num(u.input_tokens) + num(u.output_tokens))
        this.outputTokens = Math.max(this.outputTokens, num(u.output_tokens))
      }
    } else if (o.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call')) {
      const name = str(p.name) ?? 'shell'
      if (CODEX_WAITS.has(name)) this.toolUses++
      else this.tool(name, codexInput(p))
    }
  }

  over(): 'done' | 'stopped' | null {
    return this.turn?.over ?? null
  }

  about(): ReturnType<Sub['about']> {
    return { name: this.thread.name, kind: this.thread.role, model: this.model, depth: this.thread.depth }
  }
}

function codexInput(p: Json): unknown {
  const raw = p.arguments ?? p.input ?? p.action
  if (typeof raw !== 'string') return raw
  const o = parse(raw)
  if (o && Object.keys(o).length) return o
  // `exec` takes a script: the shell command in it says more than its first line
  const cmd = /\bcmd["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/.exec(raw.slice(0, 20_000))?.[1]
  return cmd ? { cmd: cmd.slice(1, -1).replace(/\\n/g, ' ').replace(/\\(["'`\\])/g, '$1') } : raw
}

/** The threads in Codex's day folders. A file is judged once, by its first line. */
class CodexThreads {
  private readonly dir: string
  private readonly days = new Map<string, { mtime: number; files: Map<string, CodexThread | null> }>()
  constructor(codexHome: string) {
    this.dir = join(codexHome, 'sessions')
  }

  /** every thread started between the two times (whole days) */
  between(from: number, to: number): CodexThread[] {
    let root: string
    try {
      root = realpathSync(this.dir)
    } catch {
      return []
    }
    const out: CodexThread[] = []
    // the folders are named in local time: a day more on each side
    const first = Math.max(from - DAY_MS, to - CODEX_DAYS_MAX * DAY_MS)
    for (let t = first; t < to + 2 * DAY_MS; t += DAY_MS) {
      const day = join(root, ...iso(t).slice(0, 10).split('-'))
      for (const th of this.day(day)) if (th) out.push(th)
    }
    return out
  }

  private day(path: string): Iterable<CodexThread | null> {
    const st = statOf(path)
    if (!st) return []
    let d = this.days.get(path)
    if (!d) {
      try {
        if (realpathSync(path) !== path) return []
      } catch {
        return []
      }
      d = { mtime: 0, files: new Map() }
      this.days.set(path, d)
    }
    if (d.mtime === st.mtimeMs) return d.files.values()
    let judged = true
    for (const e of entries(path)) {
      if (!e.isFile() || !e.name.endsWith('.jsonl') || d.files.has(e.name)) continue
      const t = threadOf(join(path, e.name))
      if (t === undefined) judged = false
      else d.files.set(e.name, t)
    }
    // looked through again while a first line is being written, or when files may still come within the same instant
    if (judged && Date.now() - st.mtimeMs > 2000) d.mtime = st.mtimeMs
    return d.files.values()
  }
}

/** null: not a thread; undefined: its first line is not whole yet */
function threadOf(path: string): CodexThread | null | undefined {
  const line = withFile(path, (fd, { size }) => {
    for (let n = 64 * 1024; ; n = CHUNK) {
      const buf = chunk.subarray(0, readSync(fd, chunk, 0, n, 0))
      const nl = buf.indexOf(0x0a)
      if (nl >= 0) return buf.toString('utf8', 0, nl)
      if (size <= buf.length) return undefined
      if (n === CHUNK) return null
    }
  })
  if (line === undefined || line === null) return line
  const o = parse(line)
  const p = obj(o?.payload)
  const id = str(p.id)
  const startedAt = time(p.timestamp) ?? time(o?.timestamp)
  if (o?.type !== 'session_meta' || !id || startedAt === null) return null
  const sub = obj(p.source).subagent
  const spawn = obj(obj(sub).thread_spawn)
  const task = str(p.agent_path)?.split('/').pop()?.replace(/_/g, ' ')
  return {
    id,
    path,
    parent: sub ? (str(spawn.parent_thread_id) ?? str(p.parent_thread_id)) : null,
    cwd: str(p.cwd),
    startedAt,
    depth: num(spawn.depth) || 1,
    name: str(task) ?? str(p.agent_nickname) ?? '',
    role: str(p.agent_role),
    ownFrom: num(p.subagent_history_start_ordinal),
  }
}

// ---- both --------------------------------------------------------------------------------------------------------

interface Known {
  subs: Map<string, Sub>
  journals: Map<string, Journal>
  running: number
  /** the latest sign of life of a running one */
  activeAt: number | null
}

export class Subagents {
  private readonly claudeProjectsDir: string
  private readonly codex: CodexThreads
  private readonly redact: (s: string) => string
  private readonly now: () => number
  private readonly agents = new Map<string, Known>()

  constructor(o: { claudeProjectsDir: string; codexHome: string; redact: (s: string) => string; now: () => number }) {
    this.claudeProjectsDir = o.claudeProjectsDir
    this.codex = new CodexThreads(o.codexHome)
    this.redact = o.redact
    this.now = o.now
  }

  /** how many run, as of the last refresh */
  running(agentId: string): number {
    return this.agents.get(agentId)?.running ?? 0
  }

  /** when a running subagent last did something, as of the last refresh */
  activeAt(agentId: string): number | null {
    return this.agents.get(agentId)?.activeAt ?? null
  }

  /** Counts the running ones again. Cheap: only files a running subagent may be writing are opened. */
  refresh(a: SubagentOwner): number {
    if (a.aliveSince === null) {
      const k = this.agents.get(a.id)
      if (k) this.count(k, null)
      return 0
    }
    const k = this.find(a)
    let left = REFRESH_CHUNKS
    for (const s of k.subs.values()) {
      if (s instanceof ClaudeSub && s.ended()) continue
      if (!s.stat() || !s.touchedSince(a.aliveSince)) continue
      while (left > 0 && s.lines.step()) left--
    }
    this.count(k, a.aliveSince)
    return k.running
  }

  /** All of them. The count kept for running() is refresh()'s: the agent may end while this reads. */
  async list(a: SubagentOwner, limit: number): Promise<SubagentList> {
    const k = this.find(a)
    const subs = [...k.subs.values()].filter((s) => s.stat())
    for (const s of subs) while (s.lines.step()) await new Promise((r) => setImmediate(r))
    const all = subs.map((s) => s.view(a.aliveSince))
    all.sort((x, y) => Number(y.status === 'running') - Number(x.status === 'running') || y.startedAt.localeCompare(x.startedAt))
    return {
      items: all.slice(0, limit),
      running: all.filter((s) => s.status === 'running').length,
      total: all.length,
      tokens: all.reduce((n, s) => n + s.tokens, 0),
    }
  }

  private count(k: Known, aliveSince: number | null): void {
    k.running = 0
    k.activeAt = null
    if (aliveSince === null) return
    for (const s of k.subs.values()) {
      if (s.status(aliveSince) !== 'running') continue
      k.running++
      k.activeAt = Math.max(k.activeAt ?? 0, s.activeAt())
    }
  }

  /** the agent's subagents, new ones included */
  private find(a: SubagentOwner): Known {
    const k = this.agents.get(a.id) ?? { subs: new Map(), journals: new Map(), running: 0, activeAt: null }
    // the one used last goes to the end; the ones not used for long are read again if they are ever asked for
    this.agents.delete(a.id)
    this.agents.set(a.id, k)
    for (const [id, o] of this.agents) {
      if (this.agents.size <= AGENTS_MAX) break
      if (o.running === 0 && id !== a.id) this.agents.delete(id)
    }
    // a sandboxed agent's files are inside its sandbox, and what it says about them is not trusted
    if (a.sandboxed) return k
    if (a.cli === 'claude') this.findClaude(a, k)
    else this.findCodex(a, k)
    return k
  }

  private findClaude(a: SubagentOwner, k: Known): void {
    const dir = a.transcriptPath ? this.claudeDir(a.transcriptPath) : null
    if (!dir) return
    const found = new Set<string>()
    const walk = (d: string, depth: number): void => {
      const list = entries(d)
      let journal = k.journals.get(d) ?? null
      // entries that are symlinks are neither files nor folders here
      if (!journal && depth > 0 && list.some((e) => e.name === 'journal.jsonl' && e.isFile())) {
        journal = new Journal(join(d, 'journal.jsonl'))
        k.journals.set(d, journal)
      }
      if (journal) while (journal.lines.step());
      for (const e of list) {
        if (found.size >= FILES_MAX) return
        const path = join(d, e.name)
        if (e.isDirectory()) {
          if (depth < 3 && e.name !== 'model-calls') walk(path, depth + 1)
          continue
        }
        const id = e.isFile() ? /^agent-(.{1,200})\.jsonl$/.exec(e.name)?.[1] : null
        if (!id) continue
        found.add(path)
        let s = k.subs.get(path) as ClaudeSub | undefined
        if (!s) {
          s = new ClaudeSub(id, path, this.redact, journal)
          k.subs.set(path, s)
        }
        s.readMeta()
      }
    }
    walk(dir, 0)
    for (const path of k.subs.keys()) if (!found.has(path)) k.subs.delete(path)
  }

  /** <projects>/<project>/<session>/subagents, only when it really is there (no symlink on the way out) */
  private claudeDir(transcript: string): string | null {
    try {
      const root = realpathSync(this.claudeProjectsDir)
      const project = realpathSync(dirname(transcript))
      if (dirname(project) !== root || !transcript.endsWith('.jsonl')) return null
      const dir = join(project, basename(transcript, '.jsonl'), 'subagents')
      return realpathSync(dir) === dir && dir.startsWith(root + sep) ? dir : null
    } catch {
      return null
    }
  }

  private findCodex(a: SubagentOwner, k: Known): void {
    const threads = this.codex.between(a.createdAt, this.now())
    const root = a.sessionId ?? ownThread(a, threads)
    if (!root) return
    const children = new Map<string, CodexThread[]>()
    for (const t of threads) if (t.parent) children.set(t.parent, [...(children.get(t.parent) ?? []), t])
    const seen = new Set([root])
    const queue = [root]
    for (let id = queue.shift(); id; id = queue.shift()) {
      for (const t of children.get(id) ?? []) {
        if (seen.has(t.id)) continue
        seen.add(t.id)
        queue.push(t.id)
        if (!k.subs.has(t.path)) k.subs.set(t.path, new CodexSub(t, this.redact))
      }
    }
  }
}

/** Codex says its thread's id only when the first turn ends: until then, the first thread started in the agent's folder */
function ownThread(a: SubagentOwner, threads: CodexThread[]): string | null {
  let cwd = a.cwd
  try {
    cwd = realpathSync(a.cwd)
  } catch {
    // gone: compared as it was written
  }
  const own = threads.filter((t) => !t.parent && (t.cwd === a.cwd || t.cwd === cwd) && t.startedAt >= a.createdAt && t.startedAt < a.createdAt + CODEX_START_MS)
  return own.sort((x, y) => x.startedAt - y.startedAt)[0]?.id ?? null
}

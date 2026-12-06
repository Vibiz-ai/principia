/**
 * Spawn tagging + reaper (LANDSCAPE.md "Elon's cut" #5). Every process Hive spawns carries `HIVE_SPAWN_ID=<owner id>`
 * (s_… session, st_… step) and `HIVE_USER_DATA=<userData>` in its env, and leads its own process group. When an owner
 * ends (exit, kill, cancel) the reaper kills its whole tree:
 *   1. the owner's process group (pgid = the leader's pid; node-pty and detached spawns both start one),
 *   2. descendants by parent pid, collected BEFORE the leader dies (children are re-parented to launchd after),
 *   3. every process whose env carries the owner's HIVE_SPAWN_ID and this Hive's HIVE_USER_DATA (`ps -E`), which
 *      catches dev servers that left the group (setsid / detached) and were re-parented,
 *   4. descendants seen by the periodic sampler while the owner ran (escapees whose env macOS hides: platform
 *      binaries such as /bin/sleep never show their env to `ps -E`).
 * Leftovers = tagged processes of this userData whose owner is no longer live (an earlier Hive run). They are listed,
 * never killed on launch. Strictly local: only /bin/ps, /usr/sbin/lsof and kill(2).
 */
import { execFile, execFileSync } from 'node:child_process'
import type { ProcessReaper, ReaperRow } from '../../shared/engine'

export const SPAWN_ENV = 'HIVE_SPAWN_ID'
export const USER_DATA_ENV = 'HIVE_USER_DATA'

/** A process table row; `env` = raw env text after the command (`ps -E`), null when not captured or hidden by macOS. */
export type ProcRow = ReaperRow

// ---------- pure parsing ----------

/** ps etime "[[dd-]hh:]mm:ss" -> ms. */
export function parseEtime(s: string): number {
  const m = s.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/)
  if (!m) return 0
  const [, d, h, mi, se] = m
  return (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(mi)) * 60 + Number(se)) * 1000
}

/** `ps -axww -o pid=,ppid=,pgid=,etime=,command=` output. */
export function parsePs(out: string): ProcRow[] {
  const rows: ProcRow[] = []
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)
    if (!m) continue
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), etimeMs: parseEtime(m[4]!), command: m[5]!.trimEnd(), env: null })
  }
  return rows
}

/**
 * Joins `ps -axww -E -o pid=,command=` output onto rows: with -E the env follows the command in the same column, so
 * the env text is what comes after the known command. Processes whose env macOS hides keep env = null.
 */
export function attachEnv(rows: ProcRow[], envOut: string): ProcRow[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  for (const line of envOut.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/)
    if (!m) continue
    const r = byPid.get(Number(m[1]))
    if (!r) continue
    const full = m[2]!
    const rest = full.startsWith(r.command) ? full.slice(r.command.length) : full
    r.env = rest.includes('=') ? ` ${rest.trim()} ` : null
  }
  return rows
}

/** The HIVE_SPAWN_ID a process carries, or null. */
export function spawnIdOf(env: string | null): string | null {
  if (!env) return null
  const m = env.match(/(?:^|\s)HIVE_SPAWN_ID=(\S+)/)
  return m ? m[1]! : null
}

/** True when the env names this Hive's data folder (values may contain spaces: match the exact assignment). */
export function ownedByUserData(env: string | null, userData: string): boolean {
  if (!env || !userData) return false
  return env.includes(` ${USER_DATA_ENV}=${userData} `)
}

/** pid -> its ancestors' pids (nearest first), from one snapshot. */
function ancestors(rows: ProcRow[], pid: number): number[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const out: number[] = []
  let cur = byPid.get(pid)
  const seen = new Set<number>()
  while (cur && cur.ppid > 1 && !seen.has(cur.ppid)) {
    seen.add(cur.ppid)
    out.push(cur.ppid)
    cur = byPid.get(cur.ppid)
  }
  return out
}

export interface TreeQuery {
  /** Owner ids whose tagged processes belong to the tree; 'any' = every tagged process of this userData. */
  spawnIds: string[] | 'any'
  userData: string
  /** Leaders (PTY / step pids): their groups and descendants belong to the tree. */
  rootPids?: number[]
  /** Pids known to belong (pre-kill snapshot, sampler). Only taken while their command still matches. */
  known?: { pid: number; command: string }[]
  /** Hive itself: its pid (and therefore its ancestors and its own group) are never touched. */
  selfPid: number
}

/** Pure: which processes of a snapshot belong to the query's tree. Never includes Hive, its ancestors or pid <= 1. */
export function collectTree(rows: ProcRow[], q: TreeQuery): ProcRow[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const self = byPid.get(q.selfPid)
  const protect = new Set<number>([0, 1, q.selfPid, ...ancestors(rows, q.selfPid)])
  const protectPgids = new Set<number>([0, 1, ...(self ? [self.pgid] : [])])
  for (const a of protect) {
    const r = byPid.get(a)
    if (r) protectPgids.add(r.pgid)
  }
  const tagged = (r: ProcRow): boolean => {
    const id = spawnIdOf(r.env)
    if (!id || !ownedByUserData(r.env, q.userData)) return false
    return q.spawnIds === 'any' || q.spawnIds.includes(id)
  }
  const picked = new Set<number>()
  const groups = new Set<number>()
  for (const pid of q.rootPids ?? []) {
    if (protect.has(pid)) continue
    const r = byPid.get(pid)
    if (r) picked.add(pid)
    // the leader may already be gone: its group id is its pid
    if (!protectPgids.has(pid)) groups.add(pid)
  }
  for (const k of q.known ?? []) {
    const r = byPid.get(k.pid)
    if (r && r.command === k.command && !protect.has(r.pid)) picked.add(r.pid)
  }
  for (const r of rows) {
    if (protect.has(r.pid)) continue
    if (tagged(r)) {
      picked.add(r.pid)
      if (!protectPgids.has(r.pgid)) groups.add(r.pgid)
    }
  }
  for (const r of rows) if (groups.has(r.pgid) && !protect.has(r.pid)) picked.add(r.pid)
  // descendants by parent pid (closure)
  const children = new Map<number, number[]>()
  for (const r of rows) {
    const l = children.get(r.ppid)
    if (l) l.push(r.pid)
    else children.set(r.ppid, [r.pid])
  }
  const stack = [...picked]
  while (stack.length) {
    const pid = stack.pop()!
    for (const c of children.get(pid) ?? []) {
      if (picked.has(c) || protect.has(c)) continue
      picked.add(c)
      stack.push(c)
    }
  }
  return rows.filter((r) => picked.has(r.pid))
}

/** A leader that ended a while ago: its pid and when it exited (ms since the epoch; null = not known). */
export interface ExitedRoot {
  pid: number
  at: number | null
}

/**
 * Pure: what is left of the process groups of leaders that ended a while ago. A leader's pid that a process holds now
 * was reused (the leader is gone): that process is never a leftover, and neither is its group. A group with that id
 * is the leader's only while it never emptied since the exit: the OS does not hand out a pid while a group with that id
 * exists, but once the last member is gone the number is free, and a process that later gets it, makes it a group and
 * exits (every Chromium app's crashpad handler, a shell pipeline whose first process ended) leaves an unrelated
 * leaderless group of the same id. So a group is taken only when one of its members started before the leader exited
 * (that member kept the id taken the whole time, so everyone in the group now joined the leader's own group). `ps`
 * gives a start time to the second, rounded down here so a doubt counts as "after". Unknown exit time: nothing.
 */
export function exitedGroupLeftovers(rows: ProcRow[], exited: readonly ExitedRoot[], selfPid: number, now = Date.now()): ProcRow[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const protect = new Set<number>([0, 1, selfPid, ...ancestors(rows, selfPid)])
  const protectPgids = new Set<number>([0, 1, ...[...protect].map((p) => byPid.get(p)?.pgid ?? 0)])
  const groups = new Set<number>()
  for (const e of exited) {
    if (!(e.pid > 1) || byPid.has(e.pid) || protectPgids.has(e.pid) || e.at === null || !Number.isFinite(e.at)) continue
    const members = rows.filter((r) => r.pgid === e.pid)
    // the latest a member can have started is now - etime (etime is rounded down to the second)
    if (members.some((r) => r.etimeMs > 0 && now - r.etimeMs <= e.at!)) groups.add(e.pid)
  }
  return rows.filter((r) => groups.has(r.pgid) && !protect.has(r.pid))
}

/** Is this row the session daemon of this data folder (`session-daemon.js --user-data <userData>`, launch.ts)? */
export function isSessionDaemonOf(r: ProcRow, userData: string): boolean {
  if (!userData || !/[/\\]session-daemon\.js(\s|$)/.test(r.command)) return false
  const flag = ` --user-data ${userData}`
  return r.command.includes(`${flag} `) || r.command.endsWith(flag)
}

/**
 * Pure (CLI-FIRST.md §13.3: "the reaper skips processes the daemon owns"): this data folder's session daemons and
 * everything they run: their descendants by parent pid and the members of the process groups those lead (a session's
 * child that left for launchd but kept its group). The app may not know what a daemon holds (it did not answer at
 * start, or refused the app): its sessions are still running there, and only the daemon (or the session's own end)
 * stops them. Never Hive itself or its ancestors.
 */
export function daemonOwned(rows: ProcRow[], userData: string, selfPid: number): Set<number> {
  const daemons = rows.filter((r) => r.pid > 1 && r.pid !== selfPid && isSessionDaemonOf(r, userData))
  if (!daemons.length) return new Set()
  const children = rows.filter((r) => daemons.some((d) => d.pid === r.ppid)).map((r) => r.pid)
  const tree = collectTree(rows, { spawnIds: [], userData, rootPids: children, selfPid })
  return new Set([...daemons.map((d) => d.pid), ...tree.map((r) => r.pid)])
}

/**
 * Pure: tagged processes of this userData whose owner is not live and that are not part of Hive's own process tree.
 * Hive's own tree = itself, its ancestors (a dev copy's `node electron .` launcher), its descendants, and anything
 * carrying the HIVE_SPAWN_ID Hive itself inherited (a dev copy started from an agent pane inherits that pane's tag, and
 * so do helpers such as crashpad that re-parent to launchd). Untagged processes never count.
 * Children of a leftover (same tree) are folded into it: only the topmost tagged process is listed.
 */
export function findLeftovers(rows: ProcRow[], o: { userData: string; live: ReadonlySet<string>; selfPid: number; selfSpawnId?: string | null }): ProcRow[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const self = byPid.get(o.selfPid)
  const own = new Set<number>([o.selfPid, ...ancestors(rows, o.selfPid)])
  // the tag Hive inherited from whoever launched it: never one of its own owners (children get their own tags)
  const ownIds = new Set([o.selfSpawnId, spawnIdOf(self?.env ?? null)].filter((x): x is string => !!x))
  const descendsFromSelf = (r: ProcRow): boolean => {
    let cur: ProcRow | undefined = r
    const seen = new Set<number>()
    while (cur && cur.ppid > 1 && !seen.has(cur.pid)) {
      seen.add(cur.pid)
      if (cur.ppid === o.selfPid) return true
      cur = byPid.get(cur.ppid)
    }
    return false
  }
  // what this data folder's session daemon runs is its sessions' (held, or not taken back yet): never a leftover
  const daemons = daemonOwned(rows, o.userData, o.selfPid)
  const isLeft = (r: ProcRow): boolean => {
    if (own.has(r.pid) || daemons.has(r.pid)) return false
    const id = spawnIdOf(r.env)
    if (!id || ownIds.has(id) || !ownedByUserData(r.env, o.userData) || o.live.has(id)) return false
    return !descendsFromSelf(r)
  }
  const left = rows.filter(isLeft)
  const leftPids = new Set(left.map((r) => r.pid))
  // keep only the topmost of each tree (a parent already listed covers its children)
  return left.filter((r) => {
    let cur = byPid.get(r.ppid)
    const seen = new Set<number>()
    while (cur && !seen.has(cur.pid)) {
      if (leftPids.has(cur.pid)) return false
      seen.add(cur.pid)
      cur = byPid.get(cur.ppid)
    }
    return true
  })
}

// ---------- system access (injectable for tests) ----------

export interface ProcessTable {
  snapshot(withEnv: boolean): Promise<ProcRow[]>
  snapshotSync(withEnv: boolean): ProcRow[]
  /** kill(2); false when the process is gone or not ours. */
  signal(pid: number, sig: NodeJS.Signals): boolean
  /** Working directories by pid (lsof); missing entries = unknown. */
  cwds(pids: number[]): Promise<Map<number, string>>
  /** §3.3: controlling terminal by pid (`ttys001`; `??` = none); missing entries = gone. Optional (tests). */
  ttys?(pids: number[]): Promise<Map<number, string>>
  /** §3.3: the executable a process really runs (lsof txt, not its argv, which it can set); null = unknown. */
  exePath?(pid: number): Promise<string | null>
}

/** A real controlling terminal (ps prints `??` or `-` for none). */
export const hasTty = (t: string | undefined | null): t is string => !!t && t !== '??' && t !== '-'
/** The executables launchd starts itself: apps (Terminal, iTerm, Claude, Raycast…) and the system's own daemons. */
export const LAUNCHD_STARTED_RE = /\.app\/Contents\/MacOS\/[^/]+$|^\/(System|usr\/sbin|usr\/libexec|sbin)\//
/**
 * Script interpreters that ship as app bundles (Xcode's and python.org's Python.app inside Python3.framework, a
 * Homebrew framework build): `/usr/bin/python3` really runs one of them. Their executable path matches
 * LAUNCHD_STARTED_RE, but they run whatever argv an agent gives them: never "an app launchd started".
 */
export const BUNDLED_INTERPRETER_RE = /\.framework\/|\/Contents\/MacOS\/(python[\d.]*|perl[\d.]*|ruby[\d.]*|node|osascript|tclsh[\d.]*|wish[\d.]*|php[\d.]*|lua[\d.]*|java|deno|bun|swift[\w.-]*|(ba|z|da|k|tc|c|fi)?sh)$/i
/**
 * An app's executable run as a plain script interpreter (Electron's node mode): a script, not an app launchd started.
 * Electron turns node mode on for ANY non-empty value: `0`, `false`, a space or a tab included (`ELECTRON_RUN_AS_NODE=' '
 * Electron -e` runs the script). `ps -E` joins the env with spaces, so an empty value and one made of whitespace read
 * the same: the name being there at all is a script. The app itself never runs with it (launch.ts drops it from the
 * daemon's env; index.ts warns when the app was started with it).
 */
export const RUNS_AS_NODE_RE = /(^|\s)ELECTRON_RUN_AS_NODE=/
export const runsAsNode = (env: string | null | undefined): boolean => !!env && RUNS_AS_NODE_RE.test(env)

const PS = '/bin/ps'
const LSOF = '/usr/sbin/lsof'
const PS_ARGS = ['-axww', '-o', 'pid=,ppid=,pgid=,etime=,command=']
const PS_ENV_ARGS = ['-axww', '-E', '-o', 'pid=,command=']
const MAX_BUFFER = 256 * 1024 * 1024

const run = (file: string, args: string[], timeout = 10_000): Promise<string> =>
  new Promise((resolve) => {
    execFile(file, args, { maxBuffer: MAX_BUFFER, timeout, encoding: 'utf8' }, (_e, stdout) => resolve(typeof stdout === 'string' ? stdout : ''))
  })
const runSync = (file: string, args: string[], timeout = 10_000): string => {
  try {
    return execFileSync(file, args, { maxBuffer: MAX_BUFFER, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (e) {
    const out = (e as { stdout?: unknown }).stdout
    return typeof out === 'string' ? out : ''
  }
}

export const systemProcessTable: ProcessTable = {
  async snapshot(withEnv) {
    const [plain, env] = await Promise.all([run(PS, PS_ARGS), withEnv ? run(PS, PS_ENV_ARGS) : Promise.resolve('')])
    const rows = parsePs(plain)
    return withEnv ? attachEnv(rows, env) : rows
  },
  snapshotSync(withEnv) {
    const rows = parsePs(runSync(PS, PS_ARGS))
    return withEnv ? attachEnv(rows, runSync(PS, PS_ENV_ARGS)) : rows
  },
  signal(pid, sig) {
    try {
      process.kill(pid, sig)
      return true
    } catch {
      return false
    }
  },
  async cwds(pids) {
    const out = new Map<number, string>()
    if (!pids.length) return out
    const text = await run(LSOF, ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')], 5000)
    let cur: number | null = null
    for (const line of text.split('\n')) {
      if (line.startsWith('p')) cur = Number(line.slice(1))
      else if (line.startsWith('n') && cur !== null) out.set(cur, line.slice(1))
    }
    return out
  },
  async ttys(pids) {
    const out = new Map<number, string>()
    if (!pids.length) return out
    for (const line of (await run(PS, ['-o', 'pid=,tty=', '-p', pids.join(',')], 5000)).split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(\S+)/)
      if (m) out.set(Number(m[1]), m[2]!)
    }
    return out
  },
  async exePath(pid) {
    const text = await run(LSOF, ['-a', '-d', 'txt', '-Fn', '-p', String(pid)], 5000)
    const first = text.split('\n').find((l) => l.startsWith('n'))
    return first ? first.slice(1) : null
  }
}

// ---------- the reaper ----------

export interface ReaperOptions {
  userData: string
  table?: ProcessTable
  selfPid?: number
  /** The HIVE_SPAWN_ID this Hive inherited. Default: $HIVE_SPAWN_ID when selfPid is the real process. */
  selfSpawnId?: string | null
  /** SIGTERM -> SIGKILL grace. Default 1500 ms. */
  graceMs?: number
  /** Descendant sampling period while owners run. Default 20 s; 0 = off. */
  sampleMs?: number
  log?: { warn(m: string, meta?: Record<string, unknown>): void; info?(m: string, meta?: Record<string, unknown>): void }
}

export interface LeftoverRow {
  pid: number
  spawnId: string
  command: string
  cwd: string | null
  etimeMs: number
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class Reaper implements ProcessReaper {
  readonly userData: string
  private table: ProcessTable
  private selfPid: number
  /** The HIVE_SPAWN_ID Hive itself inherited (started from an agent pane), or null. Never a leftover. */
  private selfSpawnId: string | null
  private graceMs: number
  /** Running owners: leader pid + descendants seen by the sampler. */
  private owners = new Map<string, { rootPid: number; known: Map<number, string>; extra?: Set<number> }>()
  private sampler: NodeJS.Timeout | null = null
  private sampling = false

  constructor(private o: ReaperOptions) {
    this.userData = o.userData
    this.table = o.table ?? systemProcessTable
    this.selfPid = o.selfPid ?? process.pid
    this.selfSpawnId = o.selfSpawnId !== undefined ? o.selfSpawnId : o.selfPid === undefined ? (process.env[SPAWN_ENV] ?? null) : null
    this.graceMs = o.graceMs ?? 1500
  }

  /** Env every spawn of `spawnId` carries (merged last into the child env). */
  tag(spawnId: string): Record<string, string> {
    const extra: Record<string, string> = {}
    for (const t of this.taggers) {
      try {
        Object.assign(extra, t(spawnId))
      } catch (e) {
        this.o.log?.warn('reaper: tagger failed', { spawnId, e: String(e) })
      }
    }
    return { ...extra, [SPAWN_ENV]: spawnId, [USER_DATA_ENV]: this.userData }
  }

  /** CLI-FIRST.md §3.2: more env for every spawn (the owner's Principia token), and a hook when an owner ends. */
  private taggers: ((spawnId: string) => Record<string, string>)[] = []
  private endHooks: ((spawnId: string) => void)[] = []
  addTagger(fn: (spawnId: string) => Record<string, string>): void {
    this.taggers.push(fn)
  }
  onOwnerEnd(fn: (spawnId: string) => void): void {
    this.endHooks.push(fn)
  }
  private ended(spawnId: string): void {
    for (const f of this.endHooks) {
      try {
        f(spawnId)
      } catch {
        /* never block a reap */
      }
    }
  }

  /** §3.3: a process snapshot shared by peer checks for 2 s. */
  private snap: { at: number; rows: Promise<ProcRow[]> } | null = null
  private rows(): Promise<ProcRow[]> {
    const now = Date.now()
    if (!this.snap || now - this.snap.at > 2000) this.snap = { at: now, rows: this.table.snapshot(true) }
    return this.snap.rows
  }
  /**
   * §3.3 peer check: is `pid` in the tree of this owner: its leader's process group and the leader's descendants by
   * parent pid (and descendants the sampler saw there before they re-parented). Never env tags: HIVE_SPAWN_ID and
   * HIVE_USER_DATA are chosen by whoever starts a process, so a stray process that sets them is still outside.
   */
  async belongsTo(spawnId: string, pid: number): Promise<boolean> {
    const o = this.owners.get(spawnId)
    if (!o) return false
    const q = (): TreeQuery => ({ spawnIds: [], userData: this.userData, rootPids: [o.rootPid, ...(o.extra ?? [])], known: this.knownOf(spawnId), selfPid: this.selfPid })
    const rows = await this.rows()
    if (collectTree(rows, q()).some((r) => r.pid === pid)) return true
    // a process started after the snapshot: walk its parents in a fresh one
    this.snap = null
    const fresh = await this.rows()
    return collectTree(fresh, q()).some((r) => r.pid === pid)
  }
  /** Is `pid` inside any live owner's tree (or tagged with this userData)? */
  async underAnyOwner(pid: number): Promise<boolean> {
    let rows = await this.rows()
    // a process started after the snapshot is in no tree of it: never read that as "under no owner", take a fresh one
    if (!rows.some((r) => r.pid === pid)) {
      this.snap = null
      rows = await this.rows()
    }
    const rootPids = [...this.owners.values()].flatMap((o) => [o.rootPid, ...(o.extra ?? [])])
    const known = [...this.owners.keys()].flatMap((id) => this.knownOf(id))
    return collectTree(rows, { spawnIds: 'any', userData: this.userData, rootPids, known, selfPid: this.selfPid }).some((r) => r.pid === pid)
  }

  /**
   * §3.3 for the founder's token, beyond the tree: why `pid` is still taken as coming from a Principia session, or
   * null. A session's process can leave the tree (fork, exit the parent: launchd adopts it) and drop HIVE_SPAWN_ID, so
   * two more things are checked:
   *   - its controlling terminal is a live owner's (a `( nohup … & )` keeps the session's tty), and
   *   - it has no terminal anywhere in its ancestry and its topmost ancestor was adopted by launchd while not being
   *     something launchd starts itself (an app, a system daemon): a double fork + setsid out of a session. The
   *     founder's own terminal, an app's agent (Claude, Raycast) and system daemons are not affected.
   * Without ttys in the process table (tests) nothing is added.
   */
  async escapedOwner(pid: number): Promise<string | null> {
    const ttyOf = this.table.ttys?.bind(this.table)
    if (!ttyOf) return null
    let rows = await this.rows()
    if (!rows.some((r) => r.pid === pid)) {
      this.snap = null
      rows = await this.rows()
    }
    const byPid = new Map(rows.map((r) => [r.pid, r]))
    const chain: number[] = []
    for (let p: number | undefined = pid; p && p > 1 && chain.length < 64 && !chain.includes(p); p = byPid.get(p)?.ppid) chain.push(p)
    const roots = [...this.owners.values()].flatMap((o) => [o.rootPid, ...(o.extra ?? [])])
    const ttys = await ttyOf([...new Set([...chain, ...roots, this.selfPid])])
    const own = ttys.get(pid)
    // a spawn without a pty (a step) inherits Principia's own terminal (a dev build started from one): not a session's
    if (hasTty(own) && own !== ttys.get(this.selfPid) && roots.some((r) => ttys.get(r) === own)) return `its terminal (${own}) is a Principia session's`
    if (chain.some((p) => hasTty(ttys.get(p)))) return null
    const top = byPid.get(chain[chain.length - 1] ?? -1)
    if (!top || top.ppid !== 1 || top.pid === this.selfPid) return null
    // the peer itself at the top: a CLI (principia runs as Principia.app's / Electron.app's own executable) that was
    // double-forked out of a session and adopted by launchd. Apps launchd starts run the CLI as their child.
    if (top.pid === pid) return 'it runs detached, with no terminal and no app above it (as a session that forked away would)'
    const exe = (await this.table.exePath?.(top.pid)) ?? top.command
    // an app's binary running a script (ELECTRON_RUN_AS_NODE) is an interpreter, not an app launchd started
    const scripted = runsAsNode(top.env)
    if (LAUNCHD_STARTED_RE.test(exe) && !scripted && !BUNDLED_INTERPRETER_RE.test(exe)) return null
    return 'it runs detached, with no terminal, from a process launchd adopted (as a session that forked away would)'
  }

  /** An owner started: remember its leader and sample its descendants while it runs. */
  register(spawnId: string, rootPid: number | null | undefined): void {
    if (!rootPid) return
    this.owners.set(spawnId, { rootPid, known: new Map() })
    const every = this.o.sampleMs ?? 20_000
    if (every > 0 && !this.sampler) {
      this.sampler = setInterval(() => void this.sample(), every)
      this.sampler.unref?.()
    }
  }

  /**
   * A process Principia starts for an owner outside its tree (a cloud chat's MCP servers, hosted on this Mac by the
   * chat hub): part of that owner from now on, for the peer check (its session token works from it) and for reaping.
   */
  adopt(spawnId: string, pid: number | null | undefined): void {
    if (!pid) return
    const o = this.owners.get(spawnId)
    if (!o) return this.register(spawnId, pid)
    ;(o.extra ??= new Set()).add(pid)
  }

  liveOwners(): string[] {
    return [...this.owners.keys()]
  }

  /** One sampling pass (cheap ps without env): descendants of each running owner's leader and group. */
  async sample(): Promise<void> {
    if (this.sampling || !this.owners.size) return
    this.sampling = true
    try {
      const rows = await this.table.snapshot(false)
      for (const [id, o] of this.owners) {
        for (const r of collectTree(rows, { spawnIds: [], userData: this.userData, rootPids: [o.rootPid], selfPid: this.selfPid })) {
          if (r.pid !== o.rootPid) o.known.set(r.pid, r.command)
        }
        if (o.known.size > 2000) o.known = new Map([...o.known].slice(-2000))
        void id
      }
    } catch (e) {
      this.o.log?.warn('reaper: sample failed', { e: String(e) })
    } finally {
      this.sampling = false
    }
  }

  /** The tree of an owner right now (call before killing its leader: its children are still attached). */
  async collect(spawnId: string, rootPids: number[] = []): Promise<ProcRow[]> {
    const rows = await this.table.snapshot(true)
    return collectTree(rows, { spawnIds: [spawnId], userData: this.userData, rootPids, known: this.knownOf(spawnId), selfPid: this.selfPid })
  }

  private knownOf(spawnId: string): { pid: number; command: string }[] {
    const o = this.owners.get(spawnId)
    return o ? [...o.known].map(([pid, command]) => ({ pid, command })) : []
  }

  /**
   * Kills an owner's whole tree: SIGTERM, then SIGKILL whatever survives `graceMs`. `pre` = rows collected before
   * the leader was killed. Forgets the owner. Returns how many processes were signalled. Never throws.
   */
  /**
   * `rootPids`: leaders that are live now (or just ended): each pid, its group and descendants are taken.
   * `exitedRoots`: leaders that ended a while ago (a session that ended while the app was away, CLI-FIRST.md §13.3).
   * The OS may have handed such a pid to anything since (the founder's editor, another session's process), so the pid
   * itself is never taken: only the members of its old process group, only while no process holds that pid, and only
   * when the group is still the leader's (exitedGroupLeftovers), each signalled by pid, never by group.
   * `exitedRootPids`: the same with no exit time known: only tagged leftovers are taken. Tagged leftovers are found by
   * their tag as always.
   */
  async reap(spawnId: string, opts: { rootPids?: number[]; exitedRoots?: ExitedRoot[]; exitedRootPids?: number[]; pre?: ProcRow[] } = {}): Promise<number> {
    try {
      const own = this.owners.get(spawnId)
      const rootPids = [...new Set([...(opts.rootPids ?? []), ...(own?.rootPid ? [own.rootPid] : []), ...(own?.extra ?? [])])]
      const known = [...this.knownOf(spawnId), ...(opts.pre ?? []).map((r) => ({ pid: r.pid, command: r.command }))]
      this.owners.delete(spawnId)
      this.stopSamplerIfIdle()
      this.ended(spawnId)
      const rows = await this.table.snapshot(true)
      const exited = [...(opts.exitedRoots ?? []), ...(opts.exitedRootPids ?? []).map((pid) => ({ pid, at: null }))]
      for (const g of exitedGroupLeftovers(rows, exited, this.selfPid)) known.push({ pid: g.pid, command: g.command })
      const q: TreeQuery = { spawnIds: [spawnId], userData: this.userData, rootPids, known, selfPid: this.selfPid }
      const first = collectTree(rows, q)
      if (!first.length) return 0
      return await this.terminate(first, q)
    } catch (e) {
      this.o.log?.warn('reaper: reap failed', { spawnId, e: String(e) })
      return 0
    }
  }

  private async terminate(targets: ProcRow[], q: TreeQuery): Promise<number> {
    const groups = new Set<number>()
    for (const pid of q.rootPids ?? []) groups.add(pid)
    for (const r of targets) if (spawnIdOf(r.env) && r.pid === r.pgid) groups.add(r.pgid)
    for (const g of groups) if (g > 1 && g !== this.selfPid) this.table.signal(-g, 'SIGTERM')
    for (const r of targets) this.table.signal(r.pid, 'SIGTERM')
    const deadline = Date.now() + this.graceMs
    let left = targets
    while (Date.now() < deadline) {
      await sleep(Math.min(200, Math.max(10, deadline - Date.now())))
      const rows = await this.table.snapshot(false)
      const alive = new Map(rows.map((r) => [r.pid, r.command]))
      left = left.filter((r) => alive.get(r.pid) === r.command)
      if (!left.length) break
    }
    for (const g of groups) if (g > 1 && g !== this.selfPid) this.table.signal(-g, 'SIGKILL')
    for (const r of left) this.table.signal(r.pid, 'SIGKILL')
    if (left.length) this.o.log?.info?.('reaper: SIGKILL after grace', { pids: left.map((r) => r.pid) })
    return targets.length
  }

  private stopSamplerIfIdle(): void {
    if (this.owners.size || !this.sampler) return
    clearInterval(this.sampler)
    this.sampler = null
  }

  /**
   * Quit: SIGKILL every tagged process of this userData now (sync; the app is going away). Returns the count.
   * `keep` (CLI-FIRST.md §13.3): owners the session daemon holds and a quit leaves running: their whole trees (group,
   * descendants, env tags) are skipped. Whatever this data folder's session daemon runs is always skipped
   * (daemonOwned): the app may not have taken it back (the daemon answered late or refused it), and with "Keep agents
   * running" off the sessions were stopped through the daemon before this sweep.
   */
  reapAllSync(keep: ReadonlySet<string> = new Set(), keepPids: readonly number[] = []): number {
    try {
      const rows = this.table.snapshotSync(true)
      const owners = [...this.owners].filter(([id]) => !keep.has(id))
      const rootPids = owners.map(([, o]) => o.rootPid)
      const known = owners.flatMap(([id]) => this.knownOf(id))
      const kept = keep.size
        ? new Set(
            collectTree(rows, {
              spawnIds: [...keep],
              userData: this.userData,
              rootPids: [...keep].flatMap((id) => {
                const o = this.owners.get(id)
                return o ? [o.rootPid, ...(o.extra ?? [])] : []
              }),
              known: [...keep].flatMap((id) => this.knownOf(id)),
              selfPid: this.selfPid
            }).map((r) => r.pid)
          )
        : new Set<number>()
      for (const p of keepPids) kept.add(p)
      // §13.3: never what this data folder's session daemon runs, taken back or not (one that did not answer this app
      // at start still runs its sessions; they are taken back when it does)
      for (const p of daemonOwned(rows, this.userData, this.selfPid)) kept.add(p)
      const targets = collectTree(rows, { spawnIds: 'any', userData: this.userData, rootPids, known, selfPid: this.selfPid }).filter((r) => !kept.has(r.pid))
      const groups = new Set<number>([...rootPids, ...targets.filter((r) => spawnIdOf(r.env) && r.pid === r.pgid).map((r) => r.pgid)])
      for (const g of groups) if (g > 1 && g !== this.selfPid && !kept.has(g)) this.table.signal(-g, 'SIGKILL')
      for (const r of targets) this.table.signal(r.pid, 'SIGKILL')
      this.owners.clear()
      this.stopSamplerIfIdle()
      return targets.length
    } catch (e) {
      this.o.log?.warn('reaper: quit reap failed', { e: String(e) })
      return 0
    }
  }

  /** Tagged processes of this userData whose owner is not live (earlier Hive runs). */
  async leftovers(live: ReadonlySet<string>): Promise<LeftoverRow[]> {
    const rows = await this.table.snapshot(true)
    const allLive = new Set([...live, ...this.owners.keys()])
    const left = findLeftovers(rows, { userData: this.userData, live: allLive, selfPid: this.selfPid, selfSpawnId: this.selfSpawnId })
    const cwds = await this.table.cwds(left.map((r) => r.pid)).catch(() => new Map<number, string>())
    return left.map((r) => ({ pid: r.pid, spawnId: spawnIdOf(r.env)!, command: r.command, cwd: cwds.get(r.pid) ?? null, etimeMs: r.etimeMs }))
  }

  /** Stops leftovers (and their trees). Pids that are no longer leftovers are skipped. Returns how many were signalled. */
  async stopLeftovers(pids: number[], live: ReadonlySet<string>): Promise<number> {
    const rows = await this.table.snapshot(true)
    const allLive = new Set([...live, ...this.owners.keys()])
    const left = findLeftovers(rows, { userData: this.userData, live: allLive, selfPid: this.selfPid, selfSpawnId: this.selfSpawnId })
    const want = new Set(pids)
    const chosen = left.filter((r) => want.has(r.pid))
    if (!chosen.length) return 0
    // each leftover's own tree: its group when it leads one, plus descendants
    const q: TreeQuery = { spawnIds: [], userData: this.userData, rootPids: chosen.filter((r) => r.pid === r.pgid).map((r) => r.pid), known: chosen.map((r) => ({ pid: r.pid, command: r.command })), selfPid: this.selfPid }
    const targets = collectTree(rows, q)
    return this.terminate(targets, q)
  }

  dispose(): void {
    if (this.sampler) clearInterval(this.sampler)
    this.sampler = null
  }
}

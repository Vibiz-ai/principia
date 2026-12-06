/**
 * Live state of interactive sessions (docs/LIVE.md §3.2, §3.8, §4, PO amendments A1/A3/A4/A9):
 * - one AgentTracker + LiveApplier per session, fed by hook lines tailed from <liveDir>/events.jsonl;
 * - a quiet-tail PTY detector (300 ms of no output, ANSI-stripped last 4 KB) for trust prompts and the hooks-broken
 *   fallback;
 * - guarded PTY replies (A9): re-detect the prompt right before writing keys, never send keys blind;
 * - idle seen-state (A3): a turn that ends while the pane is visible is never counted as Needs you;
 * - root end closes every open ask at once (A4a).
 * No Electron imports (testable with fakes).
 */
import type { AdapterId, Id, Session } from '../../shared/types'
import type { AgentNode, Ask, AskAnswer, AskOption } from '../../shared/live'
import type { LiveChannel } from '../../shared/engine'
import { HiveError } from '../../shared/errors'
import { newId } from '../../shared/ids'
import type { LiveStore, PriorRoot } from '../db/liveStore'
import type { ChatTurn } from '../../shared/chat'
import { classifyLimitText, classifyStopFailure, createAgentTracker, detectPtyPrompt, normalizeHook, ptyReplyKeys, stripAnsi, type LimitHit, type StallMonitor } from '../engine'
import { LiveApplier, type AgentTracker, type HookEvent, type LiveEmit } from './apply'
import { renderScreen } from './screen'

export const QUIET_MS = 300
const RAW_TAIL = 16 * 1024
const REPLY_SUBMIT_DELAY_MS = 40
/** a selection menu on screen: "› 1. Trust and continue", "❯ 2. No" */
const MENU = /^\s*[›❯>]\s*\d+[.)]\s+\S/m
/** a CLI transcript a hook reports: an absolute .jsonl path (never followed anywhere else) */
const TRANSCRIPT_FILE = /^\/[^\0]*\.jsonl$/

/**
 * Sequences a terminal emulator sends on its own, never typed by the user: focus in/out, mouse reports, cursor-position
 * and device-attribute replies, mode/status reports, window-size reports, OSC color replies, DCS replies (XTVERSION,
 * DECRQSS), kitty keyboard flags, and empty bracketed-paste markers. Mounting, focusing, resizing a pane or replaying
 * its scrollback (which re-runs the agent's old terminal queries) produces only these.
 */
const TERMINAL_REPORT = new RegExp(
  [
    '\\x1b\\[[IO]', // focus in/out (DECSET 1004)
    '\\x1b\\[<\\d+;\\d+;\\d+[mM]', // SGR mouse
    '\\x1b\\[M[\\s\\S]{3}', // X10 mouse
    '\\x1b\\[\\??\\d+(?:;\\d+){1,2}R', // CPR / DECXCPR
    '\\x1b\\[[?>=][\\d;]*c', // DA1 / DA2 / DA3 replies
    '\\x1b\\[\\??\\d+(?:;\\d+)*n', // DSR status reports
    '\\x1b\\[\\??[\\d;]+\\$y', // DECRPM mode reports
    '\\x1b\\[\\?\\d*u', // kitty keyboard flags
    '\\x1b\\[\\d+(?:;\\d+)+t', // window size/position reports
    '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)', // OSC replies (colors, palette)
    '\\x1bP[\\s\\S]*?\\x1b\\\\', // DCS replies (XTVERSION, DECRQSS, DA3)
    '\\x1b\\[20[01]~' // bracketed-paste markers (a real paste keeps its text after these are removed)
  ].join('|'),
  'g'
)

/** True when `data` is only terminal-generated reports (LIVE.md A4b: not the user typing). */
export function isTerminalReport(data: string): boolean {
  return data.replace(TERMINAL_REPORT, '').length === 0
}

export interface SessionLiveDeps {
  store: LiveStore
  emit(e: LiveEmit): void
  /** Write to the session's PTY (never counted as user input). */
  writePty(sessionId: Id, data: string): void
  /** Window focused AND this session's pane is the visible owner (ui:visibleOwner). */
  isVisible(sessionId: Id): boolean
  onAsk?(ask: Ask, change: 'opened' | 'resolved'): void
  /** A turn ended while unseen (A3); turnMs = how long the turn ran. */
  onIdle?(root: AgentNode, turnMs: number): void
  /** Needs-you count may have changed (badge, tray). */
  onNeedsChanged?(): void
  /** CONTRACT §13: "Stalled?" for working session roots (no PTY output and no hook line for Settings.stallMinutes). */
  stall?: StallMonitor
  /** CONTRACT §13: the session's CLI said it hit a usage / rate limit (once per episode). */
  onLimit?(root: AgentNode, hit: LimitHit): void
  /** CONTRACT §13: the limit episode ended (the user typed, a new turn started, the pane exited). */
  onLimitCleared?(sessionId: Id): void
  /** CONTRACT §13: a root became stalled (since = ISO) or recovered (null). */
  onStalled?(root: AgentNode, since: string | null): void
  now?: () => Date
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  log?: { warn(m: string, meta?: Record<string, unknown>): void }
}

/** TUI chrome that is never the agent talking: composer, footers, hints, spinners. */
const CHROME = /^(?:>|❯|\$|\?\s*for shortcuts)|Type your message|for shortcuts|esc to (?:interrupt|cancel)|Add a follow-up|Plan, search, build anything|auto-accept edits|bypass permissions|ctrl\+[a-z] to/i

/**
 * What the agent last printed, from the ANSI-stripped PTY tail: the last few lines that are not TUI chrome (box
 * borders, composer, footers). Fallback for the idle row's "what the agent said" when no hook carried the text.
 */
export function screenMessage(raw: string, maxLines = 8, maxChars = 800): string | null {
  const lines = stripAnsi(raw.slice(-8192))
    .split('\n')
    .map((l) => l.replace(/[│╭╮╰╯─━┃┏┓┗┛═║╔╗╚╝▐▛▜▌▝▘█]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((l) => l && /[\p{L}\p{N}]/u.test(l) && !CHROME.test(l))
  const out: string[] = []
  for (const l of lines.slice(-maxLines)) if (out[out.length - 1] !== l) out.push(l)
  const text = out.join('\n').replace(/^⏺\s*/gm, '')
  if (!text) return null
  return text.length > maxChars ? `…${text.slice(text.length - maxChars + 1)}` : text
}

/** Index of the last full-screen clear (ED 2/3 or RIS) in a chunk, or -1. */
function lastClear(data: string): number {
  const re = /\x1b\[[23]J|\x1bc/g
  let at = -1
  let m: RegExpExecArray | null
  while ((m = re.exec(data))) at = m.index
  return at
}

/**
 * CLI-FIRST.md §13.3: a session taken back from the session daemon. `prior`: its root before the restart; `screen`: its
 * scrollback as reattached (log tail plus what the daemon kept), so a prompt still on screen can be answered (A9).
 */
export interface ResumeFrom {
  prior: PriorRoot | null
  screen?: string
}

/** CLI-FIRST.md §13.3: what a reattached session's root starts as. */
export type ResumeTarget = 'fresh' | 'waiting' | 'working'

/**
 * The root before the restart, as a target: a turn that ended waits; Needs you on a canceled ask is still at work (a
 * terminal's permission prompt is asked again first: reopenPtyAsks).
 */
export function priorTarget(p: PriorRoot | null): ResumeTarget | null {
  if (!p) return null
  if (p.status === 'idle') return 'fresh'
  if (p.status === 'needs_you') return p.needs === 'idle' ? 'waiting' : 'working'
  if (p.status === 'working') return 'working'
  return null
}

/** A chat's own turn (the truth: it replayed the CLI's output from the daemon), as a target; null = not a chat turn. */
export function chatTarget(turn: ChatTurn | null, p: PriorRoot | null): ResumeTarget | null {
  if (turn === 'working' || turn === 'needs') return 'working'
  if (turn === 'idle' || turn === 'sleeping') return priorTarget(p) === 'fresh' ? 'fresh' : 'waiting'
  return null
}

/** One interactive session's live wiring. */
export class SessionLive {
  readonly root: AgentNode
  readonly tracker: AgentTracker
  readonly applier: LiveApplier
  private raw = ''
  private quietTimer: unknown = null
  private turnStartedAt: number | null = null
  private ended = false
  /** CLI-FIRST.md §13.3: taken back from the session daemon; its hook lines wait for resumeAfterRestart */
  private resuming: { prior: PriorRoot | null } | null
  /** while a reattached root is set to where it was: `seen` as it was, no "finished" notice */
  private quietSeen: boolean | null = null

  constructor(
    private d: SessionLiveDeps,
    readonly session: Pick<Session, 'id' | 'adapter' | 'repoId' | 'cwd' | 'title'>,
    private channel: LiveChannel | null,
    o: { resume?: ResumeFrom } = {}
  ) {
    this.resuming = o.resume ? { prior: o.resume.prior } : null
    // CLI-FIRST.md §13.3: a TUI blocked at a prompt draws nothing new after a reattach; its screen is what the log and
    // the daemon's `missed` end with. Seeded as onPtyData would have it (no quiet timer: no new screen ask opens).
    if (o.resume?.screen) {
      const t = o.resume.screen.slice(-RAW_TAIL)
      const at = lastClear(t)
      this.raw = at >= 0 ? t.slice(at) : t
    }
    const now = d.now ?? (() => new Date())
    const ts = now().toISOString()
    const rootId = newId('agent')
    this.root = d.store.insertAgent({
      id: rootId,
      kind: 'session',
      parentId: null,
      rootId,
      sessionId: session.id,
      runId: null,
      stepId: null,
      provider: session.adapter,
      repoId: session.repoId,
      cwd: session.cwd,
      title: session.title,
      agentType: null,
      externalId: null,
      toolUseId: null,
      model: null,
      depth: 0,
      background: false,
      attribution: 'exact',
      status: 'starting',
      needs: null,
      seen: false,
      activity: null,
      lastTool: null,
      toolCount: 0,
      memReads: 0,
      filesTouched: [],
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      modelUsage: null,
      report: null,
      startedAt: ts,
      updatedAt: ts,
      endedAt: null
    })
    this.tracker = createAgentTracker({
      provider: session.adapter,
      root: { kind: 'session', title: session.title, cwd: session.cwd },
      headless: false,
      now
    })
    this.applier = new LiveApplier({
      store: d.store,
      root: this.root,
      emit: d.emit,
      now,
      setTimer: d.setTimer,
      clearTimer: d.clearTimer,
      onAsk: (a, c) => {
        d.onAsk?.(a, c)
        d.onNeedsChanged?.()
      },
      beforeRootPatch: (p, cur) => this.rootPatch(p, cur)
    })
    this.applier.apply(this.tracker.begin())
    this.applier.touched(this.root.id)
    if (!this.resuming) channel?.onLine((line) => this.onLine(line))
    // CONTRACT §13: only a root that is working can stall; idle / needs-you sessions wait on the user
    d.stall?.track(session.id, {
      waiting: () => d.store.getAgent(this.root.id)?.status !== 'working',
      onChange: (since) => {
        if (this.ended && since) return
        const r = d.store.updateAgent(this.root.id, { stalledSince: since })
        this.applier.touched(r.id)
        d.onStalled?.(r, since)
      }
    })
  }

  /**
   * CLI-FIRST.md §13.3: a session taken back from the session daemon. A held CLI fires no new SessionStart, so its new
   * root starts where it was: the chat's own turn when it is a chat (`chatTurn`), else the root before the restart.
   * Quietly (no "finished" notice; seen as it was). Then what its hooks wrote while the app was away is read, and a
   * chat's turn has the last word. Call once, after `chat` is set.
   */
  resumeAfterRestart(chatTurn: ChatTurn | null = null): void {
    const r = this.resuming
    if (!r || this.ended) return
    this.resuming = null
    const chat = chatTarget(chatTurn, r.prior)
    if (!chat) this.reopenPtyAsks(r.prior)
    this.settleTo(chat ?? priorTarget(r.prior), r.prior)
    this.channel?.onLine((line) => this.onLine(line))
    if (chat) this.settleTo(chat, r.prior)
  }

  /**
   * A terminal that was at a permission prompt when Principia went away: the TUI still blocks on it and fires no new
   * hook, so its new root asks it again (Needs you, as before). A chat's stream reopens its own requests (liveReady).
   */
  private reopenPtyAsks(prior: PriorRoot | null): void {
    const asks = prior?.status === 'needs_you' && prior.needs !== 'idle' ? (prior.asks ?? []) : []
    if (!asks.length || this.ended || this.chat?.ownsAsks()) return
    this.quietSeen = prior?.seen ?? true
    try {
      if (this.d.store.getAgent(this.root.id)?.status !== 'working') this.feed({ kind: 'prompt', background: false })
      for (const a of asks) {
        if (a.toolName) this.feed({ kind: 'permission', agent: null, name: a.toolName, input: a.toolInput, title: a.title, detail: a.detail })
        else this.feed({ kind: 'notify_permission', message: a.title })
      }
      this.applier.flush()
    } finally {
      this.quietSeen = null
    }
  }

  private settleTo(t: ResumeTarget | null, prior: PriorRoot | null): void {
    const r = t ? this.d.store.getAgent(this.root.id) : null
    if (!t || !r || this.ended || this.d.store.listOpenAsks({ rootId: this.root.id }).length) return
    this.quietSeen = prior?.seen ?? true
    try {
      if (t === 'fresh' && r.status === 'starting') this.feed({ kind: 'session_start', model: prior?.model ?? null })
      else if (t === 'waiting' && !(r.status === 'needs_you' && r.needs === 'idle')) this.feed({ kind: 'stop', background: 0, report: prior?.report ?? null })
      else if (t === 'working' && r.status !== 'working') this.feed({ kind: 'prompt', background: false })
      this.applier.flush()
    } finally {
      this.quietSeen = null
    }
  }

  /** Banner of the last cleared limit episode: a later screen redraw of that old line never re-flags the session. */
  private clearedBanner: string | null = null

  /** CONTRACT §13: record a usage-limit hit on the root (no-op when the same episode is already recorded). */
  private limited(hit: LimitHit | null, fromScreen = false): void {
    if (!hit || this.ended) return
    const r = this.d.store.getAgent(this.root.id)
    if (!r) return
    if (fromScreen) {
      // a limit ends the turn: a screen banner while the agent works is old scrollback being redrawn
      if (r.status === 'working') return
      if (this.clearedBanner === `${hit.message}|${hit.resetAt ?? ''}`) return
    }
    this.lastBanner = `${hit.message}|${hit.resetAt ?? ''}`
    if (r.stopReason === 'rate_limited' && (r.resetAt ?? null) === (hit.resetAt ?? r.resetAt ?? null)) return
    const first = r.stopReason !== 'rate_limited'
    const u = this.d.store.updateAgent(r.id, { stopReason: 'rate_limited', resetAt: hit.resetAt ?? r.resetAt ?? null })
    this.applier.touched(u.id)
    if (first) this.d.onLimit?.(u, hit)
  }

  private lastBanner: string | null = null

  /** CONTRACT §13: the limit episode is over (the user typed or a new turn started). */
  private clearLimit(): void {
    const r = this.d.store.getAgent(this.root.id)
    if (!r || (r.stopReason == null && r.retryAt == null)) return
    this.clearedBanner = this.lastBanner
    const u = this.d.store.updateAgent(r.id, { stopReason: null, resetAt: null, retryAt: null })
    this.applier.touched(u.id)
    this.d.onLimitCleared?.(this.session.id)
  }

  // ---------- CHAT-UI.md §3.2: a chat pane owns this session's asks ----------
  /** Set while the session is a chat: hook permission lines are not asks then, and stdio asks are answered by it. */
  chat: { ownsAsks(): boolean; answer(ask: Ask, a: AskAnswer, gateId: string): Ask } | null = null

  /** A chat's permission / question / plan request becomes a Needs-you ask (channel stdio). */
  openChatAsk(e: { requestId: string; toolName: string; input: unknown; description: string | null; toolUseId: string | null; title?: string; options?: AskOption[] }): void {
    if (this.ended) return
    this.applier.apply(this.tracker.stream({ kind: 'permission_request', requestId: e.requestId, toolName: e.toolName, input: e.input, agentId: null, toolUseId: e.toolUseId, description: e.description, suggestions: [], ...(e.title ? { title: e.title } : {}), ...(e.options ? { options: e.options } : {}) }))
    this.applier.flush()
  }

  /** The chat was titled by its first message: Live and Needs you read the same title. */
  retitle(title: string): void {
    if (this.ended) return
    this.applier.apply(this.tracker.retitle(title))
    this.applier.flush()
  }

  /** A chat turn started: the root works (as UserPromptSubmit would make it). */
  chatWorking(): void {
    if (this.ended) return
    const r = this.d.store.getAgent(this.root.id)
    if (r?.status === 'working') return
    this.feed({ kind: 'prompt', background: false })
    this.applier.flush()
  }

  /** The chat's turn was stopped (interrupt): no Stop hook fires for it, so the root goes idle here. */
  chatStopped(): void {
    if (this.ended) return
    this.feed({ kind: 'stop', background: 0 })
    this.applier.flush()
  }

  /**
   * A chat turn ended (its result came) and the root still reads working: the Stop hook did not settle it, so the
   * root goes idle here with the turn's last words. A root working on background tasks (the hook said so) stays.
   * True when it changed something.
   */
  chatTurnEnded(report: string | null): boolean {
    if (this.ended) return false
    const r = this.d.store.getAgent(this.root.id)
    if (!r || r.status !== 'working' || /^Background:/.test(r.activity ?? '')) return false
    this.feed({ kind: 'stop', background: 0, report })
    this.applier.flush()
    return true
  }

  /** Answered in the chat (summary) or gone (null: canceled). */
  closeChatAsk(gateId: string, summary: string | null): void {
    if (this.ended || !this.tracker.ask(gateId)) return
    this.applier.apply(summary === null ? this.tracker.cancel(gateId) : this.tracker.answered(gateId, summary))
    this.applier.flush()
  }

  /** CONTRACT §13 "Retry at reset" for a session: pending resume time on the root (null = none). */
  setRetryAt(at: string | null): void {
    if (this.ended) return
    const u = this.d.store.updateAgent(this.root.id, { retryAt: at })
    this.applier.touched(u.id)
    this.applier.flush()
  }

  /** The root is (still) limited: the resume may type into the pane. */
  isLimited(): boolean {
    return this.d.store.getAgent(this.root.id)?.stopReason === 'rate_limited'
  }

  /** Resume a limited session: types "continue" and submits (separate writes, like agents:reply). */
  resume(text = 'continue'): void {
    if (this.ended) throw new HiveError('conflict', 'This session has ended')
    this.d.writePty(this.session.id, text)
    this.raw = ''
    const set = this.d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    set(() => this.d.writePty(this.session.id, '\r'), REPLY_SUBMIT_DELAY_MS)
    this.clearLimit()
    this.feed({ kind: 'user_input' })
    this.applier.flush()
  }

  get id(): Id {
    return this.session.id
  }
  private nowMs(): number {
    return (this.d.now?.() ?? new Date()).getTime()
  }

  /** A3 + idle notifications: decides `seen` when the root enters/leaves needs='idle'. */
  private rootPatch(p: Partial<AgentNode>, cur: AgentNode): Partial<AgentNode> {
    const out = { ...p }
    if (out.status === 'working' && cur.status !== 'working') {
      this.turnStartedAt = this.nowMs()
      // a new turn: the usage-limit episode (if any) is over
      if (cur.stopReason != null || cur.retryAt != null) {
        this.clearedBanner = this.lastBanner
        out.stopReason = null
        out.resetAt = null
        out.retryAt = null
        queueMicrotask(() => this.d.onLimitCleared?.(this.session.id))
      }
    }
    const enteringIdle = out.needs === 'idle' && cur.needs !== 'idle'
    const leavingIdle = out.needs !== undefined && out.needs !== 'idle' && cur.needs === 'idle'
    // "what the agent said" for the idle row: the hook's last message, else the screen tail; kept while it waits
    if ((out.needs !== undefined ? out.needs : cur.needs) === 'idle' && !out.report) {
      if (enteringIdle) {
        const said = screenMessage(this.raw)
        if (said) out.report = said
      } else if (cur.report) delete out.report
    }
    if (enteringIdle) {
      const visible = this.d.isVisible(this.session.id)
      const quiet = this.quietSeen
      out.seen = visible || (quiet ?? false)
      const turnMs = this.turnStartedAt !== null ? this.nowMs() - this.turnStartedAt : 0
      this.turnStartedAt = null
      if (!visible && quiet === null) queueMicrotask(() => this.d.onIdle?.({ ...cur, ...out } as AgentNode, turnMs))
      queueMicrotask(() => this.d.onNeedsChanged?.())
    } else if (leavingIdle) {
      out.seen = false
      queueMicrotask(() => this.d.onNeedsChanged?.())
    }
    return out
  }

  private feed(ev: HookEvent): void {
    if (this.ended) return
    this.applier.apply(this.tracker.hook(ev))
  }

  onLine(line: unknown): void {
    if (this.ended) return
    this.d.stall?.touch(this.session.id)
    // CONTRACT §13: claude's StopFailure hook carries error "rate_limit" and the CLI's limit line
    const payload = line && typeof line === 'object' ? (line as { payload?: unknown }).payload : null
    // REMOTE.md: the transcript the CLI writes (the phone reads this session as a chat); /clear moves it, last one wins
    const tp = ((payload && typeof payload === 'object' ? payload : line) as { transcript_path?: unknown } | null)?.transcript_path
    if (typeof tp === 'string' && TRANSCRIPT_FILE.test(tp)) this.transcriptPath = tp
    if (payload) this.limited(classifyStopFailure(payload, this.d.now?.() ?? new Date()))
    let evs: HookEvent[] = []
    try {
      evs = normalizeHook(this.session.adapter, line)
    } catch (e) {
      this.d.log?.warn('live: hook line not understood', { e: String(e) })
    }
    // CHAT-UI.md §3.2: the chat's stream owns its permission asks; the hook's copy would count them twice
    if (this.chat?.ownsAsks()) evs = evs.filter((ev) => ev.kind !== 'permission' && ev.kind !== 'notify_permission')
    // a chat's process sleeps and hands over to the terminal: its SessionEnd is not the session's end (exit() is)
    if (this.chat) evs = evs.filter((ev) => ev.kind !== 'session_end')
    for (const ev of evs) this.feed(ev)
  }

  /** PTY output (already redacted by SessionManager). Arms the quiet-tail detector. */
  onPtyData(data: string): void {
    if (this.ended) return
    this.d.stall?.touch(this.session.id)
    // Spinner/cursor-blink frames (no more than 2 visible characters) would push a waiting dialog out of the tail
    // within a minute or two, so the A9 guard would refuse a late reply. Keep them out of the tail; they still count as
    // output for the quiet timer.
    // A full clear (ED 2/3, RIS) wipes the screen: anything before it is no longer visible.
    const clearAt = lastClear(data)
    if (clearAt >= 0) {
      this.raw = data.slice(clearAt).slice(-RAW_TAIL)
    } else if (!this.raw || stripAnsi(data).replace(/\s+/g, '').length > 2) this.raw = (this.raw + data).slice(-RAW_TAIL)
    const clear = this.d.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout))
    const set = this.d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    if (this.quietTimer) clear(this.quietTimer)
    this.quietTimer = set(() => {
      this.quietTimer = null
      this.feed({ kind: 'pty_prompt', prompt: detectPtyPrompt(this.session.adapter, this.raw) })
      // CONTRACT §13: the CLI's own limit banner at the bottom of the screen (strict shapes only; agents quote 429s)
      if (this.session.adapter !== 'shell') {
        this.limited(classifyLimitText(stripAnsi(this.raw.slice(-4096)), this.d.now?.() ?? new Date(), { tailLines: 12, strict: true }), true)
      }
    }, QUIET_MS)
  }

  /**
   * Input from the pane (sessions:write). Only real keystrokes resolve pty asks as answered in the terminal and end an
   * idle turn (A4b). `typed === false` marks bytes xterm generated on its own (focus reports, query replies while the
   * pane mounts, replays or resizes); those and any pure terminal report never count, whatever the flag says.
   */
  onUserInput(data: string, typed?: boolean): void {
    if (this.ended || !data || typed === false || isTerminalReport(data)) return
    // The user acted on whatever was on screen: only output drawn after this keystroke may open a new screen ask.
    // Otherwise a dialog still sitting in the tail reopens an ask right after it was answered.
    this.raw = ''
    this.clearLimit()
    this.feed({ kind: 'user_input' })
  }

  /** Window focus / visible pane changed: a visible idle root becomes `seen` (A3). */
  visibilityChanged(): void {
    if (this.ended || !this.d.isVisible(this.session.id)) return
    const r = this.d.store.getAgent(this.root.id)
    if (r && r.needs === 'idle' && !r.seen) {
      this.d.store.updateAgent(r.id, { seen: true })
      this.applier.touched(r.id)
      this.d.onNeedsChanged?.()
    }
  }

  /** asks:answer for a session ask (channel pty). A9: re-detect the prompt first; never send keys blind. */
  answer(ask: Ask, a: AskAnswer): Ask {
    if (ask.status !== 'open') throw new HiveError('conflict', 'Already answered in the terminal')
    if (ask.kind === 'approval') throw new HiveError('bad_request', 'Approval cards are decided with author:decide')
    if (ask.kind === 'slack_reply') throw new HiveError('bad_request', 'Slack drafts are decided with slack:draftDecide')
    if (ask.kind === 'command') throw new HiveError('bad_request', 'Command approvals are decided with approval approve / deny')
    const chatGate = ask.channel === 'stdio' && this.chat ? this.applier.gateOf(ask.id) : null
    if (chatGate && this.chat) return this.chat.answer(ask, a, chatGate)
    const opt = a.optionId ? ask.options.find((o) => o.id === a.optionId) : null
    if (a.optionId && !opt) throw new HiveError('bad_request', 'That option is not offered for this request')
    if (!opt || (opt.kind !== 'allow' && opt.kind !== 'deny')) {
      throw new HiveError('bad_request', ask.kind === 'trust' ? 'Answer this in the terminal' : 'Choose Allow or Deny')
    }
    const gateId = this.applier.gateOf(ask.id)
    if (ask.channel !== 'pty' || !gateId) throw new HiveError('bad_request', 'This request is answered in the terminal')
    const decision = opt.kind === 'allow' ? 'allow' : 'deny'
    const keys = ptyReplyKeys(this.session.adapter, ask.kind, decision)
    const onScreen = detectPtyPrompt(this.session.adapter, this.raw)
    const tracked = this.tracker.ask(gateId)
    const fromScreen = !!tracked?.fromScreen
    const matches =
      !!onScreen &&
      onScreen.kind === ask.kind &&
      (fromScreen ? onScreen.title === ask.title : true)
    if (!keys || !matches) {
      // A9: the prompt is gone or changed; the user answered (or must answer) in the terminal.
      this.applier.resolveAsk(ask.id, 'answered', 'terminal')
      this.applier.apply(this.tracker.cancel(gateId))
      throw new HiveError('conflict', 'The prompt changed; open the terminal')
    }
    this.d.writePty(this.session.id, keys)
    // The dialog just answered stays in the byte tail until newer output pushes it out; drop it so the next quiet tail
    // neither reopens it as a fresh ask nor lets a later reply pass the A9 guard on a stale match.
    this.raw = ''
    const answered = this.applier.resolveAsk(ask.id, 'answered', 'hive', { askId: ask.id, optionId: opt.id, ...(a.message ? { message: a.message } : {}) })
    this.applier.apply(this.tracker.answered(gateId, `${opt.label}${a.message ? `: ${a.message}` : ''}`))
    this.applier.flush()
    return answered ?? this.d.store.getAsk(ask.id)!
  }

  /** REMOTE.md: the transcript path the session's hooks last reported (Claude Code), or null. */
  transcriptPath: string | null = null

  /** REMOTE.md: what the terminal shows now, as plain lines (the phone's view of a CLI with no transcript yet). */
  screen(): string | null {
    return this.ended ? null : renderScreen(this.raw) || null
  }

  /**
   * REMOTE.md: a message from the phone while the agent runs (or waits). Claude Code and Codex queue what is typed while
   * they work, so it goes in as a bracketed paste (line breaks stay inside the message) and then Enter. Never into a
   * dialog: an open ask, or a prompt on screen, refuses it (Enter there would pick whatever option is selected).
   */
  type(text: string): void {
    const held = this.typeHeld()
    if (held) throw new HiveError('conflict', held)
    this.d.writePty(this.session.id, `\x1b[200~${text}\x1b[201~`)
    this.raw = ''
    const set = this.d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    // separate write: a trailing \r in the same chunk can be read as part of a paste instead of "submit". Checked
    // again: a menu that opened since the paste (a Codex approval has no hook) would take the Enter as "Yes"
    set(() => {
      const late = this.typeHeld()
      if (!late) return this.d.writePty(this.session.id, '\r')
      this.d.log?.warn('live: phone message pasted but not sent, the terminal opened a question first; it waits in the prompt', { sessionId: this.session.id, why: late })
    }, REPLY_SUBMIT_DELAY_MS)
    this.clearLimit()
    this.feed({ kind: 'user_input' })
    this.applier.flush()
  }

  /** Why a phone message cannot go in right now (plain words), or null: it can. */
  typeHeld(): string | null {
    if (this.ended) return 'This session has ended'
    if (this.d.store.listOpenAsks({ rootId: this.root.id }).some((a) => a.kind !== 'approval' && a.kind !== 'slack_reply' && a.kind !== 'command')) return 'It is asking you something. Answer that first, then send your message.'
    if (detectPtyPrompt(this.session.adapter, this.raw)) return 'It is asking you something in the terminal. Answer it there, or wait for its card.'
    // any CLI's numbered choice with its pointer (Codex's trust and approval menus have no card): Enter would pick it
    if (MENU.test(renderScreen(this.raw, 15))) return 'It is showing a choice in the terminal. Answer it on your Mac first.'
    return null
  }

  /** agents:reply: the root waits for the user (needs='idle'). Types the text, then submits. */
  reply(text: string): void {
    const r = this.d.store.getAgent(this.root.id)
    if (this.ended || !r || r.needs !== 'idle') throw new HiveError('conflict', 'This agent is not waiting for a reply')
    this.d.writePty(this.session.id, text)
    this.raw = ''
    const set = this.d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    // separate write: a trailing \r in the same chunk can be read as part of a paste instead of "submit"
    set(() => this.d.writePty(this.session.id, '\r'), REPLY_SUBMIT_DELAY_MS)
    this.feed({ kind: 'user_input' })
    this.applier.flush()
  }

  /** PTY exit (A4a): root done/failed, every open ask closed, live dir removed. */
  exit(exitCode: number | null, byHive: boolean): void {
    if (this.ended) return
    this.d.stall?.untrack(this.session.id)
    const lr = this.d.store.getAgent(this.root.id)
    if (lr?.retryAt) this.d.store.updateAgent(lr.id, { retryAt: null })
    this.d.onLimitCleared?.(this.session.id)
    const status = exitCode === 0 || byHive ? 'done' : 'failed'
    this.applier.apply(this.tracker.end(status, status === 'failed' ? `Exited with code ${exitCode ?? '?'}` : null))
    this.ended = true
    // backstop: anything the tracker did not know about
    // approval cards (AUTHORING.md §2.1) outlive the pane: the draft stays pending
    for (const a of this.d.store.listOpenAsks({ rootId: this.root.id })) if (a.kind !== 'approval' && a.kind !== 'slack_reply' && a.kind !== 'command') this.applier.resolveAsk(a.id, 'canceled', null)
    const r = this.d.store.getAgent(this.root.id)
    if (r && (r.status === 'starting' || r.status === 'working' || r.status === 'needs_you' || r.status === 'idle')) {
      this.d.store.updateAgent(r.id, { status, needs: null, endedAt: new Date(this.nowMs()).toISOString() })
      this.applier.touched(r.id)
    }
    if (this.quietTimer) (this.d.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout)))(this.quietTimer)
    this.quietTimer = null
    this.applier.flush()
    this.channel?.close()
    this.channel = null
    this.d.onNeedsChanged?.()
  }
}

/** All live sessions. Main owns one. */
export class SessionLiveHub {
  private byId = new Map<Id, SessionLive>()
  constructor(private d: SessionLiveDeps) {}

  /** `resume`: CLI-FIRST.md §13.3, taken back from the session daemon (then call resumeAfterRestart). */
  open(session: Pick<Session, 'id' | 'adapter' | 'repoId' | 'cwd' | 'title'>, channel: LiveChannel | null, o: { resume?: ResumeFrom } = {}): SessionLive | null {
    if (session.adapter === 'shell') {
      channel?.close()
      return null
    }
    const s = new SessionLive(this.d, session, channel, o)
    this.byId.set(session.id, s)
    return s
  }
  get(sessionId: Id): SessionLive | null {
    return this.byId.get(sessionId) ?? null
  }
  /** The live session owning an agent (root or subagent), if any. */
  byAgent(agentId: Id): SessionLive | null {
    const a = this.d.store.getAgent(agentId)
    if (!a?.sessionId) return null
    return this.byId.get(a.sessionId) ?? null
  }
  exited(sessionId: Id, exitCode: number | null, byHive: boolean): void {
    const s = this.byId.get(sessionId)
    if (!s) return
    this.byId.delete(sessionId)
    s.exit(exitCode, byHive)
  }
  visibilityChanged(): void {
    for (const s of this.byId.values()) s.visibilityChanged()
  }
  answer(ask: Ask, a: AskAnswer): Ask {
    const s = ask.sessionId ? this.byId.get(ask.sessionId) : null
    if (!s) throw new HiveError('conflict', 'This session has ended')
    return s.answer(ask, a)
  }
  /** CONTRACT §13: the live session with this id (retry / resume). */
  live(sessionId: Id): SessionLive | null {
    return this.byId.get(sessionId) ?? null
  }
  reply(agentId: Id, text: string): void {
    const s = this.byAgent(agentId)
    if (!s || s.root.id !== agentId) throw new HiveError('conflict', 'This agent is not waiting for a reply')
    s.reply(text)
  }
  size(): number {
    return this.byId.size
  }
  adapters(): AdapterId[] {
    return [...this.byId.values()].map((s) => s.session.adapter)
  }
}

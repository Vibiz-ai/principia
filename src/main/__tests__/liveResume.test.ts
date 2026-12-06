/**
 * QA (feat/session-daemon): idle chats taken back from the session daemon showed "Working…" after every restart until
 * their next turn (sidebar, status bar "6 working", Phone API live:true "Working", `principia wait --for idle` never met).
 *
 * Cause: SessionManager.reattach started a fresh live root (tracker.begin(): status `starting`), the live dir was tailed
 * from its end, and a held CLI fires no new SessionStart; chatTurnEnded only settles a root that reads working. Now a
 * reattached root starts where it was: a chat's own turn (replayed from the daemon) has the last word, else the root as
 * it read when the app went away (LiveStore.bootRecover keeps it), quietly (no "finished" notice, `seen` as it was).
 * What a session's hooks wrote while the app was away is read on reattach (the bridge keeps its read position in the
 * live dir), so a terminal whose turn ended while the app was away reads idle too. A chat's open requests that were
 * reopened before its live root existed become its Needs-you asks (ChatHub.liveReady).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DB } from '../db'
import { LiveStore } from '../db/liveStore'
import { SessionLive, SessionLiveHub, chatTarget, priorTarget, type SessionLiveDeps } from '../live/sessionLive'
import { OFFSET_FILE, createLiveBridge } from '../live/bridge'
import { ChatHub, type ChatHoldMeta } from '../chat/chatHub'
import type { ChatAskBridge } from '../chat/chatSession'
import type { ChildLike } from '../chat/streamProc'
import { InAppHost } from '../host/processHost'
import type { PtyLike } from '../sessions'

let nativeOk = true
try {
  openDatabase(':memory:').close()
} catch {
  nativeOk = false
}
const d = nativeOk ? describe : describe.skip

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const wrap = (payload: Record<string, unknown>): unknown => ({ v: 1, provider: 'claude', received_at: new Date().toISOString(), payload })
const hookLine = (payload: Record<string, unknown>): string => `${JSON.stringify(wrap(payload))}\n`
const session = { id: 's_aaaaaaaaaa', adapter: 'claude' as const, repoId: null, cwd: '/tmp/x', title: 'Chat' }

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-resume-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('resume targets', () => {
  it('the root before the restart, and a chat\'s own turn over it', () => {
    expect(priorTarget(null)).toBeNull()
    expect(priorTarget({ status: 'idle', needs: null, seen: false, report: null, activity: null, model: null })).toBe('fresh')
    expect(priorTarget({ status: 'needs_you', needs: 'idle', seen: true, report: 'Done.', activity: 'Your turn', model: null })).toBe('waiting')
    // its ask was canceled at boot: still at work, never "Needs you" on nothing
    expect(priorTarget({ status: 'needs_you', needs: 'permission', seen: false, report: null, activity: null, model: null })).toBe('working')
    expect(priorTarget({ status: 'working', needs: null, seen: false, report: null, activity: 'Bash', model: null })).toBe('working')
    expect(priorTarget({ status: 'starting', needs: null, seen: false, report: null, activity: null, model: null })).toBeNull()
    const fresh = { status: 'idle' as const, needs: null, seen: false, report: null, activity: null, model: null }
    expect(chatTarget('idle', fresh)).toBe('fresh')
    expect(chatTarget('sleeping', null)).toBe('waiting')
    expect(chatTarget('idle', { ...fresh, status: 'working' })).toBe('waiting')
    expect(chatTarget('working', fresh)).toBe('working')
    expect(chatTarget('needs', fresh)).toBe('working')
    expect(chatTarget('terminal', fresh)).toBeNull()
    expect(chatTarget(null, fresh)).toBeNull()
  })
})

d('a session taken back from the session daemon: its live root (CLI-FIRST.md §13.3)', () => {
  let db: DB
  let live: LiveStore
  let idles: number
  const deps = (): SessionLiveDeps => ({ store: live, emit: () => undefined, writePty: () => undefined, isVisible: () => false, onIdle: () => void idles++ })

  beforeEach(() => {
    db = openDatabase(':memory:')
    live = new LiveStore(db)
    idles = 0
  })
  afterEach(() => db.close())

  /** a session's root as the last app run left it, then the restart (boot recovery keeps the kept session's state) */
  const before = (feed: (s: SessionLive) => void, keep = true): void => {
    const s = new SessionLive(deps(), session, null)
    feed(s)
    s.applier.flush()
    live.bootRecover(keep ? new Set([session.id]) : new Set())
  }
  const rootOf = (s: SessionLive) => live.getAgent(s.root.id)!

  it('QA repro: an idle chat (its SessionStart came) reads idle again, not "starting" until its next turn', () => {
    before((s) => s.onLine(wrap({ hook_event_name: 'SessionStart', model: 'opus' })))
    // the old way: a fresh root, nothing ever settles it
    const old = new SessionLive(deps(), session, null)
    expect(rootOf(old).status).toBe('starting')
    old.exit(0, true)

    before((s) => s.onLine(wrap({ hook_event_name: 'SessionStart', model: 'opus' })))
    const s = new SessionLive(deps(), session, null, { resume: { prior: live.takeRestarted(session.id) } })
    s.resumeAfterRestart('idle')
    expect(rootOf(s)).toMatchObject({ status: 'idle', needs: null })
    expect(idles).toBe(0)
  })

  it('a chat whose turn ended before the quit waits for its founder as it did (seen as it was, its last words, no new notice)', () => {
    before((s) => {
      s.chatWorking()
      s.chatTurnEnded('The menu is live.')
    })
    const prior = live.takeRestarted(session.id)
    expect(prior).toMatchObject({ status: 'needs_you', needs: 'idle', seen: false, report: 'The menu is live.' })
    expect(live.takeRestarted(session.id)).toBeNull() // once
    idles = 0
    const s = new SessionLive(deps(), session, null, { resume: { prior } })
    s.resumeAfterRestart('sleeping')
    expect(rootOf(s)).toMatchObject({ status: 'needs_you', needs: 'idle', seen: false, report: 'The menu is live.' })
    expect(idles).toBe(0)
    // one the founder had seen stays seen (not counted as Needs you again)
    const s2 = new SessionLive(deps(), { ...session, id: 's_bbbbbbbbbb' }, null, { resume: { prior: { ...prior!, seen: true } } })
    s2.resumeAfterRestart('idle')
    expect(rootOf(s2)).toMatchObject({ needs: 'idle', seen: true })
    expect(idles).toBe(0)
  })

  it('a chat mid-turn reads working; with no prior and no chat turn it stays as a new start', () => {
    before((s) => s.onLine(wrap({ hook_event_name: 'SessionStart' })))
    const s = new SessionLive(deps(), session, null, { resume: { prior: live.takeRestarted(session.id) } })
    s.resumeAfterRestart('working')
    expect(rootOf(s).status).toBe('working')
    const n = new SessionLive(deps(), { ...session, id: 's_cccccccccc' }, null, { resume: { prior: null } })
    n.resumeAfterRestart(null)
    expect(rootOf(n).status).toBe('starting')
  })

  it('only kept sessions are remembered, and the hub opens a reattached root in resume mode', () => {
    before((s) => s.onLine(wrap({ hook_event_name: 'SessionStart' })), false)
    expect(live.takeRestarted(session.id)).toBeNull()
    const hub = new SessionLiveHub(deps())
    const s = hub.open(session, null, { resume: { prior: { status: 'idle', needs: null, seen: false, report: null, activity: null, model: null } } })!
    expect(rootOf(s).status).toBe('starting')
    s.resumeAfterRestart(null)
    expect(rootOf(s).status).toBe('idle')
  })

  it('a terminal whose turn ended while the app was away reads idle: its hook lines from then are read, earlier ones never twice', async () => {
    const b1 = createLiveBridge({ userData: tmp, execPath: '/x', hookScript: '/y', pollMs: 20 })
    const ch1 = b1.open({ sessionId: session.id })
    const s1 = new SessionLive(deps(), session, ch1)
    const events = path.join(ch1.dir, 'events.jsonl')
    fs.appendFileSync(events, hookLine({ hook_event_name: 'SessionStart' }))
    fs.appendFileSync(events, hookLine({ hook_event_name: 'UserPromptSubmit', prompt: 'build it' }))
    fs.appendFileSync(events, hookLine({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'make' } }))
    await sleep(80)
    expect(rootOf(s1).status).toBe('needs_you')
    expect(fs.readFileSync(path.join(ch1.dir, OFFSET_FILE), 'utf8')).toBe(String(fs.statSync(events).size))
    // the app is killed (nothing closes); its live dir stays for the daemon's session
    live.bootRecover(new Set([session.id]))
    const prior = live.takeRestarted(session.id)
    expect(prior).toMatchObject({ status: 'needs_you', needs: 'permission' })
    // while away: the permission was answered in the terminal and the turn ended
    fs.appendFileSync(events, hookLine({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: 'ok' }))
    fs.appendFileSync(events, hookLine({ hook_event_name: 'Stop', last_assistant_message: 'Built.' }))
    const b2 = createLiveBridge({ userData: tmp, execPath: '/x', hookScript: '/y', pollMs: 20 })
    const ch2 = b2.reopen({ sessionId: session.id })
    const s2 = new SessionLive(deps(), session, ch2, { resume: { prior } })
    await sleep(60)
    // its lines wait until it is resumed (a chat link set first, as the app does)
    expect(rootOf(s2).status).toBe('starting')
    s2.resumeAfterRestart(null)
    await sleep(60)
    expect(rootOf(s2)).toMatchObject({ status: 'needs_you', needs: 'idle', report: 'Built.' })
    // the permission request from before the restart was not read again
    expect(live.listOpenAsks({ rootId: s2.root.id })).toHaveLength(0)
    s1.exit(0, true)
    s2.exit(0, true)
  })

  it('QA repro: a terminal at a permission prompt reads Needs you again with its ask, not "Working… / Thinking"', () => {
    let opened = 0
    const asked = (): SessionLiveDeps => ({ ...deps(), onAsk: (_a, c) => void (c === 'opened' && opened++) })
    before((s) => {
      s.onLine(wrap({ hook_event_name: 'SessionStart' }))
      s.onLine(wrap({ hook_event_name: 'UserPromptSubmit', prompt: 'clean up' }))
      s.onLine(wrap({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }))
    })
    const prior = live.takeRestarted(session.id)
    expect(prior).toMatchObject({ status: 'needs_you', needs: 'permission' })
    expect(prior!.asks).toEqual([expect.objectContaining({ kind: 'permission', toolName: 'Bash', toolInput: { command: 'rm -rf build' } })])
    // the old root's ask was canceled with it
    expect(live.openAskCount()).toBe(0)
    const s = new SessionLive(asked(), session, null, { resume: { prior } })
    s.resumeAfterRestart(null)
    const root = rootOf(s)
    expect(root).toMatchObject({ status: 'needs_you', needs: 'permission' })
    expect(root.activity).toMatch(/^Waiting for you: Bash rm -rf build/)
    const asks = live.listOpenAsks({ rootId: s.root.id })
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ kind: 'permission', channel: 'pty', toolName: 'Bash', title: prior!.asks![0].title })
    expect(opened).toBe(1)
    expect(live.needsYouCount()).toBe(1)
    expect(idles).toBe(0)
    // answered in the terminal afterwards: the tool's PostToolUse closes it and the turn goes on
    s.onLine(wrap({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, tool_response: 'ok' }))
    s.applier.flush()
    expect(live.listOpenAsks({ rootId: s.root.id })).toHaveLength(0)
    expect(rootOf(s)).toMatchObject({ status: 'working', needs: null })
    s.exit(0, true)
  })

  it('a Notification-only permission prompt (no tool name) is asked again too; typing in the pane answers it', () => {
    before((s) => {
      s.onLine(wrap({ hook_event_name: 'UserPromptSubmit', prompt: 'x' }))
      s.onLine(wrap({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }))
    })
    const prior = live.takeRestarted(session.id)
    expect(prior!.asks).toEqual([expect.objectContaining({ toolName: null, title: 'Claude needs your permission to use Bash' })])
    const s = new SessionLive(deps(), session, null, { resume: { prior } })
    s.resumeAfterRestart(null)
    expect(rootOf(s)).toMatchObject({ status: 'needs_you', needs: 'permission' })
    expect(live.listOpenAsks({ rootId: s.root.id }).map((a) => a.title)).toEqual(['Claude needs your permission to use Bash'])
    s.onUserInput('1', true)
    s.applier.flush()
    expect(live.listOpenAsks({ rootId: s.root.id })).toHaveLength(0)
    s.exit(0, true)
  })

  it('only a terminal reopens its prompt: a chat (it owns its asks), a turn that ended, or an older prior (no asks) do not', () => {
    const p = { status: 'needs_you' as const, needs: 'permission' as const, seen: false, report: null, activity: null, model: null }
    const asks = [{ kind: 'permission' as const, toolName: 'Bash', toolInput: { command: 'make' }, title: 'Bash make', detail: null }]
    // a chat: its stream reopens its own requests (liveReady)
    const c = new SessionLive(deps(), { ...session, id: 's_eeeeeeeeee' }, null, { resume: { prior: { ...p, asks } } })
    c.chat = { ownsAsks: () => true, answer: (a) => a }
    c.resumeAfterRestart('needs')
    expect(live.listOpenAsks({ rootId: c.root.id })).toHaveLength(0)
    expect(rootOf(c).status).toBe('working')
    // a chat's own turn wins even in a pane that does not own asks
    const c2 = new SessionLive(deps(), { ...session, id: 's_ffffffffff' }, null, { resume: { prior: { ...p, asks } } })
    c2.resumeAfterRestart('idle')
    expect(live.listOpenAsks({ rootId: c2.root.id })).toHaveLength(0)
    // a turn that ended (needs idle) asks nothing
    const w = new SessionLive(deps(), { ...session, id: 's_gggggggggg' }, null, { resume: { prior: { ...p, needs: 'idle', report: 'Done.', asks } } })
    w.resumeAfterRestart(null)
    expect(rootOf(w)).toMatchObject({ status: 'needs_you', needs: 'idle' })
    expect(live.listOpenAsks({ rootId: w.root.id })).toHaveLength(0)
    // a prior from before this fix (no asks): working, as before
    const o = new SessionLive(deps(), { ...session, id: 's_hhhhhhhhhh' }, null, { resume: { prior: p } })
    o.resumeAfterRestart(null)
    expect(rootOf(o).status).toBe('working')
    for (const x of [c, c2, w, o]) x.exit(0, true)
  })

  it('a terminal still at its prompt after a real restart (bridge): asked again, and its hook lines from then on still close it', async () => {
    const b1 = createLiveBridge({ userData: tmp, execPath: '/x', hookScript: '/y', pollMs: 20 })
    const ch1 = b1.open({ sessionId: session.id })
    const s1 = new SessionLive(deps(), session, ch1)
    const events = path.join(ch1.dir, 'events.jsonl')
    fs.appendFileSync(events, hookLine({ hook_event_name: 'UserPromptSubmit', prompt: 'clean' }))
    fs.appendFileSync(events, hookLine({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }))
    await sleep(80)
    expect(rootOf(s1)).toMatchObject({ status: 'needs_you', needs: 'permission' })
    live.bootRecover(new Set([session.id]))
    const prior = live.takeRestarted(session.id)
    const ch2 = createLiveBridge({ userData: tmp, execPath: '/x', hookScript: '/y', pollMs: 20 }).reopen({ sessionId: session.id })
    const s2 = new SessionLive(deps(), session, ch2, { resume: { prior } })
    s2.resumeAfterRestart(null)
    await sleep(60)
    // nothing new from the TUI (still blocked at the prompt): Needs you, one ask, as before the quit
    expect(rootOf(s2)).toMatchObject({ status: 'needs_you', needs: 'permission' })
    expect(live.listOpenAsks({ rootId: s2.root.id })).toHaveLength(1)
    // the founder answers in the terminal: the hooks say so
    fs.appendFileSync(events, hookLine({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, tool_response: 'ok' }))
    fs.appendFileSync(events, hookLine({ hook_event_name: 'Stop', last_assistant_message: 'Cleaned.' }))
    await sleep(80)
    expect(live.listOpenAsks({ rootId: s2.root.id })).toHaveLength(0)
    expect(rootOf(s2)).toMatchObject({ status: 'needs_you', needs: 'idle', report: 'Cleaned.' })
    s1.exit(0, true)
    s2.exit(0, true)
  })

  it('a reopened live dir with no read position (an older build) reads from its end', async () => {
    const b1 = createLiveBridge({ userData: tmp, execPath: '/x', hookScript: '/y', pollMs: 20 })
    const ch1 = b1.open({ sessionId: session.id })
    const events = path.join(ch1.dir, 'events.jsonl')
    fs.appendFileSync(events, hookLine({ hook_event_name: 'UserPromptSubmit', prompt: 'x' }))
    await sleep(60)
    fs.rmSync(path.join(ch1.dir, OFFSET_FILE))
    const lines: unknown[] = []
    const ch2 = createLiveBridge({ userData: tmp, execPath: '/x', hookScript: '/y', pollMs: 20 }).reopen({ sessionId: session.id })
    ch2.onLine((l) => lines.push(l))
    await sleep(60)
    expect(lines).toHaveLength(0)
    // a position that is not a line start is not trusted either
    fs.writeFileSync(path.join(ch2.dir, OFFSET_FILE), '3')
    const ch3 = createLiveBridge({ userData: tmp, execPath: '/x', hookScript: '/y', pollMs: 20 }).reopen({ sessionId: session.id })
    const more: unknown[] = []
    ch3.onLine((l) => more.push(l))
    await sleep(60)
    expect(more).toHaveLength(0)
    ch3.close()
    ch2.close()
    ch1.close()
  })
})

/** A held `claude -p` child (the daemon's): stdout lines in, stdin lines out. */
class FakeChild extends EventEmitter implements ChildLike {
  pid = 7311
  private out = new EventEmitter()
  stdout = { on: (ev: 'data', cb: (d: string) => void) => this.out.on(ev, cb) }
  stderr = { on: () => undefined }
  stdin = { write: (): boolean => true, end: (): void => undefined }
  kill(): boolean {
    return true
  }
}

describe('a chat taken back: its open requests wait for its live root (ChatHub.liveReady)', () => {
  it('become Needs-you asks once the root exists; one answered meanwhile does not', () => {
    let bridge: ChatAskBridge | null = null
    const opened: string[] = []
    const hub = new ChatHub({
      userData: tmp,
      emit: () => undefined,
      redact: (t) => t,
      openChatsAs: () => 'chat',
      claudeVersion: () => null,
      killGroup: () => false,
      claudeDir: () => path.join(tmp, 'claude'),
      asks: () => bridge,
      host: new InAppHost(() => ({}) as PtyLike)
    })
    const j = (...o: unknown[]): string => o.map((x) => `${JSON.stringify(x)}\n`).join('')
    const out = j(
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'make' } }] } },
      { type: 'control_request', request_id: 'r_new', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'make' }, tool_use_id: 'tu1' } }
    )
    const meta: ChatHoldMeta = {
      kind: 'chat',
      v: 1,
      file: '/bin/claude',
      interactiveArgs: ['--session-id', 'conv-1'],
      cwd: tmp,
      env: {},
      cols: 80,
      rows: 24,
      state: { mode: 'chat', startedAs: 'chat', convId: 'conv-1', started: false, model: null, permissionMode: 'default', titled: true }
    }
    const chat = hub.reattach('s_dddddddddd', meta, { kind: 'chat', child: new FakeChild() as never, out, input: '', truncated: false })
    expect(chat.turn).toBe('needs')
    // no live root yet: nothing reached Needs you
    bridge = { open: (e) => void opened.push(e.requestId), close: () => undefined }
    expect(opened).toEqual([])
    hub.liveReady('s_dddddddddd')
    expect(opened).toEqual(['r_new'])
    // once only
    hub.liveReady('s_dddddddddd')
    expect(opened).toEqual(['r_new'])
  })
})

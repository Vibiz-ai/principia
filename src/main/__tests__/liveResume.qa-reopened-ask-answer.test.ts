/**
 * QA (feat/session-daemon): a terminal-mode Claude session at a permission prompt is taken back from the session daemon.
 * Its ask is reopened on the new root (Needs you, "Allow once" / "Deny"), but answering that card (or from the phone)
 * fails with "The prompt changed; open the terminal" although the dialog is still the last thing on its screen. The
 * A9 guard reads SessionLive.raw, and a reattached session's raw starts empty: SessionManager.reattach puts the log
 * tail and `missed` into its scrollback only, never into the live detector. The failed answer also closes the ask
 * ('answered' via 'terminal') and the root goes back to working while the TUI is still blocked at the prompt.
 *
 * Reproduced on an isolated instance (fake claude TUI that draws a real "Do you want to proceed? / ❯ 1. Yes" dialog):
 * before a quit, asks.answer allow -> answered/hive and the key reaches the TUI; after quit + relaunch,
 * asks.answer allow -> HiveError(conflict) "The prompt changed; open the terminal", no key, root "working".
 *
 * Fixed: SessionManager.reattach hands its scrollback (log tail plus `missed`) to live.start as `screen`, and the
 * reattached SessionLive starts its screen from it (cut at the last clear, as onPtyData does; no new screen ask).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DB } from '../db'
import { Store } from '../db/store'
import { LiveStore } from '../db/liveStore'
import { SessionLive } from '../live/sessionLive'
import { SessionManager, type PtyLike, type SessionDeps } from '../sessions'
import type { Session } from '../../shared/types'

let nativeOk = true
try {
  openDatabase(':memory:').close()
} catch {
  nativeOk = false
}
const d = nativeOk ? describe : describe.skip
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const wrap = (payload: Record<string, unknown>): unknown => ({ v: 1, provider: 'claude', received_at: new Date().toISOString(), payload })

class HeldPty implements PtyLike {
  readonly hosted = 'daemon' as const
  written: string[] = []
  private dataCb: (d: string) => void = () => {}
  constructor(public pid: number) {}
  onData(cb: (d: string) => void) {
    this.dataCb = cb
  }
  onExit() {}
  write(d: string) {
    this.written.push(d)
  }
  resize() {}
  kill() {}
  detach() {}
  emit(d: string) {
    this.dataCb(d)
  }
}

const DIALOG = '\x1b[2J\x1b[H Bash command\r\n   rm -rf build\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n'

let db: DB
let store: Store
let live: LiveStore
let tmp: string

beforeEach(() => {
  if (!nativeOk) return
  db = openDatabase(':memory:')
  store = new Store(db)
  live = new LiveStore(db)
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-qa-reask-'))
})
afterEach(() => {
  if (!nativeOk) return
  db.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** SessionManager wired to SessionLive as src/main/index.ts does (live.start / live.data). */
function manager(ptys: HeldPty[], lives: Map<string, SessionLive>): SessionManager {
  const paths = { userData: tmp, artifactsRoot: path.join(tmp, 'artifacts'), sessionLogsDir: path.join(tmp, 'logs'), scratchDir: path.join(tmp, 'scratch') }
  for (const p of Object.values(paths)) fs.mkdirSync(p, { recursive: true })
  const box: { mgr: SessionManager | null } = { mgr: null }
  const deps: SessionDeps = {
    store,
    paths,
    spawnPty: () => {
      const p = new HeldPty(4242)
      ptys.push(p)
      return p
    },
    interactiveSpawn: (_p, opts) => ({ file: '/bin/claude', args: [], stripEnv: [], agentSessionId: opts.freshAgentSessionId ?? 'u' }),
    baseEnv: () => ({ PATH: '/usr/bin', HOME: '/Users/x' }),
    secrets: { resolve: () => ({}), redact: (t) => t },
    emitData: () => undefined,
    emitExit: () => undefined,
    emitUpdated: () => undefined,
    keepOnQuit: () => true,
    live: {
      open: () => null,
      start: (s: Session, _ch, o) => {
        const resume = o?.reattached ? { prior: live.takeRestarted(s.id), screen: o.screen } : undefined
        const sl = new SessionLive(
          { store: live, emit: () => undefined, writePty: (id, data) => box.mgr?.write(id, data), isVisible: () => false },
          s,
          null,
          resume ? { resume } : {}
        )
        lives.set(s.id, sl)
        if (resume) sl.resumeAfterRestart(null)
      },
      data: (id, data) => lives.get(id)?.onPtyData(data),
      input: () => undefined,
      exit: () => undefined
    }
  }
  box.mgr = new SessionManager(deps)
  return box.mgr
}

d('QA: a reattached terminal at a permission prompt can be answered from its reopened card', () => {
  /** First app run: a terminal-mode claude session at its permission dialog, kept by the daemon over a quit. */
  async function atDialogThenQuit(): Promise<Session> {
    const ptys1: HeldPty[] = []
    const lives1 = new Map<string, SessionLive>()
    const m1 = manager(ptys1, lives1)
    const s = m1.create({ adapter: 'claude', cols: 120, rows: 30 })
    const sl1 = lives1.get(s.id)!
    sl1.onLine(wrap({ hook_event_name: 'UserPromptSubmit', prompt: 'clean up' }))
    sl1.onLine(wrap({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }))
    ptys1[0]!.emit(DIALOG)
    await sleep(60)
    sl1.applier.flush()
    expect(live.listOpenAsks({ rootId: sl1.root.id })).toHaveLength(1)
    await m1.shutdown() // kept by the daemon
    live.bootRecover(new Set([s.id]))
    return s
  }

  it('Allow once on the reopened ask types the answer into the terminal, as it did before the quit', async () => {
    const s = await atDialogThenQuit()
    // relaunch: the daemon hands the same pty back
    const ptys2: HeldPty[] = []
    const lives2 = new Map<string, SessionLive>()
    const m2 = manager(ptys2, lives2)
    const pty = new HeldPty(4242)
    m2.reattach(store.getSession(s.id)!, pty, { missed: '' })
    // the dialog is still on its screen (scrollback ends with it)
    expect(m2.attach(s.id).scrollback.endsWith('   2. No\r\n')).toBe(true)
    const sl2 = lives2.get(s.id)!
    const [ask] = live.listOpenAsks({ rootId: sl2.root.id })
    expect(ask).toMatchObject({ kind: 'permission', channel: 'pty' })
    // today: HiveError(conflict) "The prompt changed; open the terminal", nothing typed, the ask closed
    // the phone's screen view of the reattached terminal shows the dialog too
    expect(sl2.screen()).toContain('Do you want to proceed?')
    const answered = sl2.answer(ask!, { askId: ask!.id, optionId: 'allow' })
    expect(answered.answeredVia).toBe('hive')
    expect(pty.written).toEqual(['1'])
    expect(live.listOpenAsks({ rootId: sl2.root.id })).toHaveLength(0)
  })

  it('the seeded screen opens no second ask while the reattached TUI stays quiet', async () => {
    const s = await atDialogThenQuit()
    const ptys2: HeldPty[] = []
    const lives2 = new Map<string, SessionLive>()
    const m2 = manager(ptys2, lives2)
    m2.reattach(store.getSession(s.id)!, new HeldPty(4242), { missed: '' })
    const sl2 = lives2.get(s.id)!
    await sleep(60)
    sl2.applier.flush()
    expect(live.listOpenAsks({ rootId: sl2.root.id })).toHaveLength(1)
    expect(live.getAgent(sl2.root.id)).toMatchObject({ status: 'needs_you', needs: 'permission' })
  })

  it('the dialog answered in the terminal while the app was away: the A9 guard still refuses to type blind', async () => {
    const s = await atDialogThenQuit()
    const ptys2: HeldPty[] = []
    const lives2 = new Map<string, SessionLive>()
    const m2 = manager(ptys2, lives2)
    const pty = new HeldPty(4242)
    // what the daemon kept since the app's last mark: the dialog was answered and the screen cleared and redrawn
    m2.reattach(store.getSession(s.id)!, pty, { missed: '\x1b[2J\x1b[H⏺ Removed build/\r\n' })
    const sl2 = lives2.get(s.id)!
    expect(sl2.screen()).not.toContain('Do you want to proceed?')
    const asks = live.listOpenAsks({ rootId: sl2.root.id })
    expect(asks).toHaveLength(1)
    for (const a of asks) expect(() => sl2.answer(a, { askId: a.id, optionId: 'allow' })).toThrow('The prompt changed; open the terminal')
    expect(pty.written).toEqual([])
  })

  it('a reattached screen keeps only its last 16 KB, as live output does', async () => {
    const s = await atDialogThenQuit()
    const ptys2: HeldPty[] = []
    const lives2 = new Map<string, SessionLive>()
    const m2 = manager(ptys2, lives2)
    m2.reattach(store.getSession(s.id)!, new HeldPty(4242), { missed: 'x'.repeat(40_000) })
    const sl2 = lives2.get(s.id)!
    const scr = sl2.screen() ?? ''
    expect(scr).not.toContain('Do you want to proceed?')
    expect(scr.length).toBeGreaterThan(0)
  })
})

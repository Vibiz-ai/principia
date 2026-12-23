/**
 * The main process's side of the Mac's session sync (session-sync.ts): the schedule, the worker that reads the
 * files, the status the page shows, and the calls it asks the page to run on the VM.
 *
 * The VM's tunnel (the relay pairing's secret) is the page's: it asks the main process for nothing but digests and
 * runs exactly two commands for it, session.import.state and session.import (packages/web lib/macSessions.tsx).
 *
 * IPC: page -> main  principia:sessions:ready (true/false: the page can run calls on the VM)
 *                    principia:sessions:result {id, ok, result | error}
 *                    principia:sessions:status (sync) -> SyncStatus
 *      main -> page  principia:sessions:call {id, name, args}
 *                    principia:sessions:changed SyncStatus
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { IpcMain, IpcMainEvent, WebContents } from 'electron'
import {
  SESSION_DIGEST_MAX_CHARS,
  SessionSync,
  SyncSchedule,
  SYNC_FIRST_DELAY_MS,
  type SessionDigest,
  type SyncStatus,
  type WorkerMsg,
  type WorkerStart,
} from './session-sync.ts'

/** a git that runs without asking to install the Command Line Tools (plain /usr/bin/git may pop that dialog) */
export function findGit(exists: (p: string) => boolean = existsSync): string | null {
  const c = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/Library/Developer/CommandLineTools/usr/bin/git', '/Applications/Xcode.app/Contents/Developer/usr/bin/git']
  return c.find((p) => exists(p)) ?? null
}

export interface SessionSyncHostOptions {
  ipcMain: IpcMain
  /** the page's origin: only its frames are listened to */
  origin: string
  /** out/session-worker.cjs */
  workerFile: string
  /** where the memo lives (userData) */
  memoFile: string
  home: string
  env: NodeJS.ProcessEnv
  /** folders whose sessions are never sent: the app's own server's data dir ("This Mac" worktrees) */
  exclude: string[]
  initial: { lastSyncAt: string | null; sessions: number | null }
  saveStatus(s: { lastSyncAt: string | null; sessions: number | null }): void
  log(m: string): void
}

const CALL_TIMEOUT_MS = 3 * 60_000

export function startSessionSync(o: SessionSyncHostOptions): { attach(wc: WebContents): void; stop(): void } {
  let page: WebContents | null = null
  let ready = false
  let nextId = 1
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>()
  const failAll = (why: string) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer)
      p.reject(new Error(why))
      pending.delete(id)
    }
  }
  const call = (name: string, args: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      if (!page || page.isDestroyed() || !ready) return reject(new Error('the app has no connection to the VM'))
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${name} timed out`))
      }, CALL_TIMEOUT_MS)
      pending.set(id, { resolve, reject, timer })
      page.send('principia:sessions:call', { id, name, args })
    })

  const claudeConfig = o.env.CLAUDE_CONFIG_DIR || join(o.home, '.claude')
  const codexHome = o.env.CODEX_HOME || join(o.home, '.codex')
  const gitBin = findGit()

  async function* digests(held: Record<string, string>): AsyncGenerator<SessionDigest[]> {
    const data: WorkerStart = { claudeProjectsDir: join(claudeConfig, 'projects'), codexHome, memoFile: o.memoFile, held, exclude: o.exclude, gitBin }
    // eval: the bundle sits inside app.asar, which the main process's fs reads and a worker's loader does not
    const w = new Worker(readFileSync(o.workerFile, 'utf8'), { eval: true, workerData: data })
    const queue: WorkerMsg[] = []
    let wake: (() => void) | null = null
    let dead: string | null = null
    const push = () => {
      const r = wake
      wake = null
      r?.()
    }
    w.on('message', (m: WorkerMsg) => {
      queue.push(m)
      push()
    })
    w.on('error', (e) => {
      dead = e.message
      push()
    })
    w.on('exit', (code) => {
      dead ??= `the session reader stopped (${code})`
      push()
    })
    try {
      for (;;) {
        while (!queue.length) {
          if (dead) throw new Error(dead)
          await new Promise<void>((r) => (wake = r))
        }
        const m = queue.shift()!
        if (m.t === 'done') return
        if (m.t === 'error') throw new Error(m.message)
        yield m.items as SessionDigest[]
        w.postMessage({ t: 'next' })
      }
    } finally {
      void w.terminate()
    }
  }

  const sync = new SessionSync(
    {
      ready: () => ready && page !== null && !page.isDestroyed(),
      call: (name, args) => call(name, args),
      digests,
      onStatus: (s: SyncStatus) => {
        if (!s.running) o.saveStatus({ lastSyncAt: s.lastSyncAt, sessions: s.sessions })
        if (page && !page.isDestroyed()) page.send('principia:sessions:changed', s)
      },
      log: o.log,
    },
    o.initial,
  )
  const schedule = new SyncSchedule({ run: () => sync.run() })

  const fromPage = (e: IpcMainEvent) => page !== null && e.sender === page && e.senderFrame?.url.startsWith(`${o.origin}/`) === true
  o.ipcMain.on('principia:sessions:ready', (e, on: boolean) => {
    if (!fromPage(e)) return
    ready = on === true
    if (!ready) return failAll('the page let go of the VM connection')
    // on start (and after a reload or a pairing): soon, unless a sync is already planned
    if (!schedule.pending) schedule.kick(SYNC_FIRST_DELAY_MS)
  })
  o.ipcMain.on('principia:sessions:result', (e, r: { id: number; ok: boolean; result?: unknown; error?: string }) => {
    if (!fromPage(e)) return
    const p = pending.get(Number(r?.id))
    if (!p) return
    pending.delete(Number(r.id))
    clearTimeout(p.timer)
    if (r.ok) p.resolve(r.result)
    else p.reject(new Error(String(r.error ?? 'failed')))
  })
  o.ipcMain.on('principia:sessions:status', (e) => {
    e.returnValue = fromPage(e) ? sync.status() : null
  })
  o.log(`sessions: will sync ${join(claudeConfig, 'projects')} and ${codexHome} to the VM (digests up to ${SESSION_DIGEST_MAX_CHARS} chars)`)

  return {
    attach(wc) {
      page = wc
      ready = false
      // a reload drops the page's tunnel: wait for it to say ready again
      wc.on('did-navigate', () => {
        ready = false
        failAll('the page reloaded')
      })
      wc.on('render-process-gone', () => {
        ready = false
        failAll('the page is gone')
      })
    },
    stop() {
      schedule.stop()
      failAll('the app is quitting')
    },
  }
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll } from 'vitest'
import { DaemonClient } from '../src/client.ts'

const made: string[] = []
// registered on the root suite of every test file that imports this module
afterAll(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

export function tmpDir(prefix = 'pd-'): string {
  // short: a unix socket path has to stay under ~104 bytes on macOS
  const d = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), prefix))
  made.push(d)
  return d
}

export async function until<T>(f: () => T | Promise<T>, what: string, timeoutMs = 8000, everyMs = 25): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const v = await f()
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, everyMs))
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Collects a process's output through attachStream. */
export async function collect(c: DaemonClient, procId: string, from = 0): Promise<{ text: () => string; start: () => number; exits: unknown[] }> {
  let text = ''
  let start = -1
  const exits: unknown[] = []
  await c.attachStream(procId, from, {
    onData: (s, d) => {
      if (start < 0) start = s
      text += d
    },
    onExit: (e) => exits.push(e),
  })
  return { text: () => text, start: () => start, exits }
}

export const BASE_ENV: Record<string, string> = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.tmpdir(), TERM: 'xterm-256color', LANG: 'C' }

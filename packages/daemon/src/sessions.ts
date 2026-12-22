/**
 * The daemon's sessions file and orphan reaping.
 *
 * Every daemon keeps `<runDir>/daemon-v<major>-<pid>.sessions.json` (0600) up to date: where it listens (a retired
 * daemon moved its socket aside), whether it is retiring, and the processes it holds with their pid, start identity
 * and systemd scope. A restarted principiad reads these files to find every live daemon (the current one and any
 * retiring one) and attaches to their processes again. A daemon that starts reads the files of daemons that are gone
 * (crashed, SIGKILLed, OOM-killed): processes they held that still run are orphans with no terminal reader, so it
 * kills them (their process group, and their scope) and removes the file. principiad sees those agents missing from
 * every daemon's list and resumes them (`claude --resume`).
 *
 * Pids are reused; a pid is only acted on when its start identity (`procIdent`) is the one recorded at spawn.
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import type { MemoryCap } from './memcap.ts'

export const SESSIONS_RE = /^daemon-v(\d+)-(\d+)\.sessions\.json$/

export const sessionsFileName = (proto: number, pid: number): string => `daemon-v${proto}-${pid}.sessions.json`
export const retiredSocketName = (proto: number, pid: number): string => `daemon-v${proto}-retired-${pid}.sock`

export const SessionsFile = z.object({
  v: z.literal(1),
  proto: z.number().int(),
  pid: z.number().int(),
  /** start identity of the daemon process itself */
  ident: z.string().nullable(),
  socket: z.string(),
  version: z.string(),
  startedAt: z.string(),
  retiring: z.boolean(),
  procs: z.array(
    z.object({
      procId: z.string(),
      pid: z.number().int(),
      ident: z.string().nullable(),
      scope: z.string().nullable(),
      startedAt: z.string(),
      live: z.boolean(),
    }),
  ),
})
export type SessionsFile = z.infer<typeof SessionsFile>

/**
 * Something that tells one process from a later one with the same pid: its start time. Linux: field 22 of
 * /proc/<pid>/stat (clock ticks since boot); elsewhere `ps -o lstart=`. null = no such process.
 */
export function procIdent(pid: number): string | null {
  if (!(pid > 0)) return null
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      // rest[0] is field 3 (state); a zombie has finished: it is not a process to keep or kill
      if (rest[0] === 'Z') return null
      return rest[19] ?? null
    } catch {
      return null
    }
  }
  try {
    const out = execFileSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (!out || out.startsWith('Z')) return null
    return out.replace(/^\S+\s+/, '').replace(/\s+/g, ' ')
  } catch {
    return null
  }
}

/** SIGTERM/SIGKILL to the process group of `pid` (a PTY child leads its own session), else to the pid alone. */
export function killGroup(pid: number, sig: NodeJS.Signals): boolean {
  if (!(pid > 1)) return false
  try {
    process.kill(-pid, sig)
    return true
  } catch {
    try {
      process.kill(pid, sig)
      return true
    } catch {
      return false
    }
  }
}

export function writeSessionsFile(file: string, body: SessionsFile): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function readSessionsFiles(runDir: string): { file: string; body: SessionsFile }[] {
  let names: string[] = []
  try {
    names = fs.readdirSync(runDir)
  } catch {
    return []
  }
  const out: { file: string; body: SessionsFile }[] = []
  for (const n of names) {
    if (!SESSIONS_RE.test(n)) continue
    const file = path.join(runDir, n)
    try {
      const parsed = SessionsFile.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')))
      if (parsed.success) out.push({ file, body: parsed.data })
    } catch {
      /* half-written or gone */
    }
  }
  return out
}

/** A daemon that wrote this file still runs (same pid, same start). */
export function daemonAlive(body: SessionsFile, ident: (pid: number) => string | null = procIdent): boolean {
  const now = ident(body.pid)
  return now !== null && (body.ident === null || now === body.ident)
}

export interface ReapOptions {
  selfPid: number
  ident?: (pid: number) => string | null
  kill?: (pid: number, sig: NodeJS.Signals) => boolean
  memoryCap?: MemoryCap
  graceMs?: number
  log?: { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }
}

export interface Reaped {
  daemonPid: number
  procId: string
  pid: number
  /** it was still running and was killed (false: it had already ended) */
  killed: boolean
}

/** Kills what dead daemons left running and removes their files (and a retired one's moved socket). */
export async function reapOrphans(runDir: string, o: ReapOptions): Promise<Reaped[]> {
  const ident = o.ident ?? procIdent
  const kill = o.kill ?? killGroup
  const reaped: Reaped[] = []
  for (const { file, body } of readSessionsFiles(runDir)) {
    if (body.pid === o.selfPid || daemonAlive(body, ident)) continue
    const victims = body.procs.filter((p) => p.live && p.ident !== null && ident(p.pid) === p.ident)
    for (const p of victims) kill(p.pid, 'SIGTERM')
    const deadline = Date.now() + (o.graceMs ?? 1500)
    while (victims.some((p) => ident(p.pid) === p.ident) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    for (const p of victims) if (ident(p.pid) === p.ident) kill(p.pid, 'SIGKILL')
    for (const p of body.procs) {
      // a scope outlives its main process when children escaped the group: stop it either way
      if (p.scope && o.memoryCap?.available) await o.memoryCap.stop(p.scope)
      reaped.push({ daemonPid: body.pid, procId: p.procId, pid: p.pid, killed: victims.includes(p) })
    }
    o.log?.warn('daemon: reaped what a dead daemon left', { daemonPid: body.pid, procs: body.procs.length, killed: victims.length })
    fs.rmSync(file, { force: true })
    // a retired daemon's moved socket is nobody's now (the main socket is checked by the next listen)
    if (/-retired-\d+\.sock$/.test(body.socket)) fs.rmSync(body.socket, { force: true })
  }
  return reaped
}

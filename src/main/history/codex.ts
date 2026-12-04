/**
 * Codex sessions, read-only, for Search (search.ts) and Resume: `$CODEX_HOME/sessions` (default ~/.codex/sessions)
 * holds `YYYY/MM/DD/rollout-<time>-<uuid>.jsonl`. Line 1 is `session_meta` (id, cwd); messages are
 * `response_item` lines with `payload.type = "message"` and `role` user or assistant. Files are opened read-only and
 * symlinks are never followed. No Electron imports.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const CODEX_FILE = /^rollout-.*-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/

/** Roots to read: HIVE_CODEX_DIRS overrides (tests); else $CODEX_HOME/sessions and ~/.codex/sessions. */
export function codexRoots(env: Record<string, string | undefined>, home = os.homedir()): string[] {
  const raw = env.HIVE_CODEX_DIRS
    ? env.HIVE_CODEX_DIRS.split(':').filter(Boolean)
    : [env.CODEX_HOME ? path.join(env.CODEX_HOME, 'sessions') : '', path.join(home, '.codex', 'sessions')].filter(Boolean)
  const out: string[] = []
  for (const r of raw) {
    try {
      const real = fs.realpathSync(r)
      if (!out.includes(real)) out.push(real)
    } catch {
      /* missing */
    }
  }
  return out
}

export interface CodexFile {
  file: string
  id: string
  mtimeMs: number
  size: number
}

/** Every rollout file under the roots (any depth up to 4: YYYY/MM/DD), newest first. lstat, no symlinks. */
export function codexFiles(roots: string[]): CodexFile[] {
  const out: CodexFile[] = []
  const walk = (dir: string, depth: number): void => {
    let ents: fs.Dirent[] = []
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (depth < 4) walk(p, depth + 1)
        continue
      }
      const m = CODEX_FILE.exec(e.name)
      if (!m || !e.isFile()) continue
      try {
        const st = fs.lstatSync(p)
        if (st.isFile()) out.push({ file: p, id: m[1]!.toLowerCase(), mtimeMs: st.mtimeMs, size: st.size })
      } catch {
        /* gone */
      }
    }
  }
  for (const r of roots) walk(r, 0)
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

const PRINCIPIA_HINT = 'Save files you create for the user ('

// what Codex itself puts in the user role: the environment block, AGENTS.md and instruction wrappers
const CODEX_WRAPPER = /^\s*(<environment_context>|<user_instructions>|<permissions instructions>|<developer|# AGENTS\.md|<INSTRUCTIONS>|<turn_aborted>)/

/** The visible text of one Codex line: what you typed or Codex's written answer; null for anything else. */
export function codexLineText(rec: Record<string, unknown>): { role: 'you' | 'claude'; text: string } | null {
  if (rec.type !== 'response_item') return null
  const p = rec.payload as { type?: unknown; role?: unknown; content?: unknown } | undefined
  if (!p || p.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant') || !Array.isArray(p.content)) return null
  let text = p.content
    .filter((b): b is { text: string } => !!b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string')
    .map((b) => b.text)
    .join(' ')
  // Principia's own preamble on a step's prompt (adapters.ts artifactsHint): the request starts after the blank line
  if (p.role === 'user' && text.startsWith(PRINCIPIA_HINT)) {
    const at = text.indexOf('\n\n')
    text = at < 0 ? '' : text.slice(at + 2)
  }
  if (!text.trim() || (p.role === 'user' && CODEX_WRAPPER.test(text))) return null
  return { role: p.role === 'user' ? 'you' : 'claude', text: text.replace(/\s+/g, ' ').trim() }
}

/** The session's working folder, from its first line (session_meta). */
export function codexCwd(rec: Record<string, unknown>): string | null {
  if (rec.type !== 'session_meta') return null
  const cwd = (rec.payload as { cwd?: unknown } | undefined)?.cwd
  return typeof cwd === 'string' ? cwd : null
}

/** One Codex session by id (for Resume): its file and folder, or null. */
export function findCodexSession(roots: string[], id: string): { file: string; cwd: string | null } | null {
  const want = id.toLowerCase()
  const f = codexFiles(roots).find((x) => x.id === want)
  if (!f) return null
  let cwd: string | null = null
  try {
    const fd = fs.openSync(f.file, 'r')
    try {
      const buf = Buffer.alloc(64 * 1024)
      const n = fs.readSync(fd, buf, 0, buf.length, 0)
      // the first line also carries Codex's full instructions, so it can be longer than what is read: take cwd by pattern
      const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buf.subarray(0, n).toString('utf8').split('\n')[0] ?? '')
      if (m) cwd = JSON.parse(m[1]!) as string
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    /* unreadable */
  }
  return { file: f.file, cwd }
}

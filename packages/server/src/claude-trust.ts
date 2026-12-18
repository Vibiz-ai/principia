/**
 * Claude Code asks "Is this a project you trust?" the first time it opens a folder, and an agent's terminal would sit
 * at that prompt forever. Adding a project is the owner trusting it, so principiad records that in Claude Code's own
 * config (~/.claude.json, `projects[<repo>].hasTrustDialogAccepted`). Trusting the repo's root covers every worktree
 * of it (Claude Code checks the repository a worktree belongs to).
 *
 * Claude Code rewrites that file itself, so this writes only when the flag is missing, keeps every other key as it
 * is, and replaces the file atomically (temp file + rename, same mode). A file it cannot parse is left alone.
 */
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type TrustResult = 'already' | 'written' | 'skipped'

export function ensureClaudeTrust(claudeJsonPath: string | null, folder: string): TrustResult {
  if (!claudeJsonPath) return 'skipped'
  let data: Record<string, unknown> = {}
  let mode = 0o600
  if (existsSync(claudeJsonPath)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(claudeJsonPath, 'utf8'))
    } catch {
      return 'skipped'
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'skipped'
    data = parsed as Record<string, unknown>
    mode = statSync(claudeJsonPath).mode & 0o777
  }
  const projects = data.projects && typeof data.projects === 'object' && !Array.isArray(data.projects) ? (data.projects as Record<string, unknown>) : {}
  const entry = projects[folder] && typeof projects[folder] === 'object' ? (projects[folder] as Record<string, unknown>) : {}
  if (entry.hasTrustDialogAccepted === true) return 'already'
  projects[folder] = { ...entry, hasTrustDialogAccepted: true }
  data.projects = projects
  const tmp = join(dirname(claudeJsonPath), `.claude.json.principia-${process.pid}.tmp`)
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, claudeJsonPath)
  return 'written'
}

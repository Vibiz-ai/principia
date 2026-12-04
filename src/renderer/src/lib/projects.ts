/**
 * The Projects door (`principia project`, CLI-FIRST.md §13.6): each repository with what runs in it now, its open
 * worktrees and the commands that do the same from a terminal. Pure.
 */
import type { Id, Repo, RunWorktree, Session } from '@shared/types'
import { companyOf } from './companyModel'

export interface ProjectRow {
  repo: Repo
  companyId: Id
  /** chats and terminals running in it now */
  running: number
  /** of those, plain terminals */
  terminals: number
  /** every session ever started there (ended ones included) */
  sessions: number
  /** worktrees still on disk (creating, active or kept) */
  worktrees: RunWorktree[]
  lastUsed: string | null
}

const OPEN_WT = new Set<RunWorktree['status']>(['creating', 'active', 'kept'])

/** Rows for one business (scope) or every business (null), in the sidebar's order: company order, then name. */
export function projectRows(repos: readonly Repo[], sessions: readonly Session[], worktrees: readonly RunWorktree[], scope: Id | null): ProjectRow[] {
  const shown = repos.filter((r) => !scope || companyOf(r) === scope)
  return shown
    .map<ProjectRow>((repo) => {
      const mine = sessions.filter((s) => s.repoId === repo.id)
      const live = mine.filter((s) => s.status === 'running')
      const last = mine.map((s) => s.startedAt).sort().at(-1) ?? null
      return {
        repo,
        companyId: companyOf(repo),
        running: live.length,
        terminals: live.filter((s) => s.adapter === 'shell').length,
        sessions: mine.length,
        worktrees: worktrees.filter((w) => OPEN_WT.has(w.status) && (w.repoId === repo.id || (!w.repoId && w.repoPath === repo.path))),
        lastUsed: last
      }
    })
    .sort((a, b) => (a.companyId === b.companyId ? (a.repo.companyOrder ?? 1e9) - (b.repo.companyOrder ?? 1e9) || a.repo.name.localeCompare(b.repo.name) : a.companyId.localeCompare(b.companyId)))
}

/** One line under a project's name: "2 running · 1 terminal · 3 worktrees" (or where it is). */
export function projectLine(r: ProjectRow): string {
  if (!r.repo.exists) return 'Folder not found'
  const parts: string[] = []
  if (r.running) parts.push(`${r.running} running`)
  if (r.terminals) parts.push(`${r.terminals} terminal${r.terminals === 1 ? '' : 's'}`)
  if (r.worktrees.length) parts.push(`${r.worktrees.length} worktree${r.worktrees.length === 1 ? '' : 's'}`)
  if (!r.repo.isGit) parts.push('not a git repository')
  return parts.join(' · ') || 'Nothing running'
}

/** The `principia …` commands a project row's actions are (its "Copy as command" menu). */
export function projectCommands(r: Pick<ProjectRow, 'repo' | 'companyId'>): { id: string; label: string; path: string; args: Record<string, unknown> }[] {
  const biz = { companyId: r.companyId }
  return [
    { id: 'chat', label: 'New chat here', path: 'chat start', args: { repoId: r.repo.id, ...biz } },
    { id: 'terminal', label: 'New terminal here', path: 'terminal create', args: { repoId: r.repo.id, adapter: 'shell', ...biz } },
    { id: 'worktree', label: 'New worktree with an agent', path: 'worktree create', args: { project: r.repo.name, title: 'What to do', ...biz } },
    { id: 'worktrees', label: 'List worktrees', path: 'worktree list', args: {} }
  ]
}

import { describe, expect, it } from 'vitest'
import type { Repo, RunWorktree, Session } from '@shared/types'
import { projectCommands, projectLine, projectRows } from './projects'
import { commandLine } from './cmd'

const repo = (id: string, companyId: string, o: Partial<Repo> = {}): Repo => ({ id, name: id.replace('repo_', ''), path: `/code/${id}`, addedAt: '2026-01-01', exists: true, isGit: true, liveSessions: 0, companyId, ...o }) as Repo
const sess = (id: string, repoId: string | null, status: 'running' | 'exited', adapter = 'claude', startedAt = '2026-02-01'): Session => ({ id, repoId, status, adapter, startedAt }) as unknown as Session
const wt = (id: string, repoId: string | null, status: RunWorktree['status'], repoPath = ''): RunWorktree => ({ id, runId: 'run_1', repoId, repoPath, path: `/wt/${id}`, branch: 'b', base: 'main', status, keptReason: null, error: null, createdAt: '', removedAt: null })

describe('Projects door rows', () => {
  const repos = [repo('repo_b', 'co_1', { companyOrder: 1 }), repo('repo_a', 'co_1', { companyOrder: 0 }), repo('repo_x', 'co_2'), repo('repo_gone', 'co_1', { exists: false, companyOrder: 2 })]
  const sessions = [sess('s1', 'repo_a', 'running'), sess('s2', 'repo_a', 'running', 'shell'), sess('s3', 'repo_a', 'exited', 'claude', '2026-03-01'), sess('s4', null, 'running'), sess('s5', 'repo_x', 'running')]
  const wts = [wt('wt_1', 'repo_a', 'active'), wt('wt_2', 'repo_a', 'removed'), wt('wt_3', null, 'kept', '/code/repo_b')]

  it('lists one business in its sidebar order, with what runs there', () => {
    const rows = projectRows(repos, sessions, wts, 'co_1')
    expect(rows.map((r) => r.repo.id)).toEqual(['repo_a', 'repo_b', 'repo_gone'])
    expect(rows[0]).toMatchObject({ running: 2, terminals: 1, sessions: 3, lastUsed: '2026-03-01' })
    expect(rows[0]!.worktrees.map((w) => w.id)).toEqual(['wt_1'])
    // a worktree without a repo id matches by path
    expect(rows[1]!.worktrees.map((w) => w.id)).toEqual(['wt_3'])
  })

  it('every business when there is no scope', () => {
    expect(projectRows(repos, sessions, wts, null)).toHaveLength(4)
  })

  it('says what matters in one line', () => {
    const rows = projectRows(repos, sessions, wts, 'co_1')
    expect(projectLine(rows[0]!)).toBe('2 running · 1 terminal · 1 worktree')
    expect(projectLine(rows[2]!)).toBe('Folder not found')
    expect(projectLine({ ...rows[1]!, worktrees: [] })).toBe('Nothing running')
  })

  it('each action is a real principia command line', () => {
    const r = projectRows(repos, sessions, wts, 'co_1')[0]!
    const lines = projectCommands(r).map((c) => commandLine(c.path, c.args))
    expect(lines[0]).toBe('principia chat start --repo-id repo_a --business co_1')
    expect(lines[1]).toBe('principia terminal create --repo-id repo_a --adapter shell --business co_1')
    expect(lines[2]).toBe("principia worktree create a --title 'What to do' --business co_1")
    expect(lines[3]).toBe('principia worktree list')
  })
})

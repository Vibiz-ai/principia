import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LoginExec } from '../src/logins.ts'
import { type Harness, harness } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

const repo = (n: number, extra: Record<string, unknown> = {}) => ({
  full_name: `octo/repo-${n}`,
  clone_url: `https://github.com/octo/repo-${n}.git`,
  description: n === 2 ? 'The billing API' : null,
  private: n % 2 === 0,
  pushed_at: '2026-12-20T10:00:00Z',
  ...extra,
})

function fakeGh(pages: unknown[][] | null): { exec: LoginExec; calls: string[][] } {
  const calls: string[][] = []
  const exec: LoginExec = {
    async run(_file, args) {
      calls.push(args)
      if (!pages) return { code: 1, out: 'To get started with GitHub CLI, please run:  gh auth login\n' }
      const page = Number(/[?&]page=(\d+)/.exec(args[1] ?? '')?.[1] ?? 1)
      return { code: 0, out: `${JSON.stringify(pages[page - 1] ?? [])}\n\n` }
    },
    spawn() {
      throw new Error('no logins here')
    },
  }
  return { exec, calls }
}

describe('github.repos: pick a repo instead of typing its URL', () => {
  it('lists repos, filters by words, marks the ones already added, and caches', async () => {
    const gh = fakeGh([[repo(1), repo(2), repo(3)]])
    h = await harness({ loginExec: gh.exec })
    const all = await h.ok('github.repos', {})
    expect(all.loggedIn).toBe(true)
    expect(all.items.map((r: any) => r.fullName)).toEqual(['octo/repo-1', 'octo/repo-2', 'octo/repo-3'])
    expect(all.items[1]).toMatchObject({ url: 'https://github.com/octo/repo-2.git', description: 'The billing API', private: true, projectId: null })

    const billing = await h.ok('github.repos', { query: 'billing' })
    expect(billing.items.map((r: any) => r.fullName)).toEqual(['octo/repo-2'])
    expect(gh.calls.length).toBe(1) // the second call came from the cache

    // a project made from repo-3 (its repoUrl written another way) marks it as added
    h.srv.services.core.db.run(
      `INSERT INTO projects(id, name, slug, repo_path, repo_url, default_branch, notes_path, created_at) VALUES ('prj_x', 'R3', 'r3', '/tmp/r3', 'git@github.com:octo/repo-3.git', 'main', '/tmp/r3/NOTES.md', '2026-12-20T10:00:00Z')`,
    )
    const marked = await h.ok('github.repos', { query: 'repo-3' })
    expect(marked.items[0].projectId).toBe('prj_x')
  })

  it('reads more than one page', async () => {
    const first = Array.from({ length: 100 }, (_, i) => repo(i + 1))
    const gh = fakeGh([first, [repo(101)]])
    h = await harness({ loginExec: gh.exec })
    const r = await h.ok('github.repos', { query: 'repo-101' })
    expect(r.items.map((x: any) => x.fullName)).toEqual(['octo/repo-101'])
    expect(gh.calls.length).toBe(2)
  })

  it('says when GitHub is not logged in', async () => {
    h = await harness({ loginExec: fakeGh(null).exec })
    expect(await h.ok('github.repos', {})).toEqual({ loggedIn: false, items: [] })
  })
})

describe('project.add empty: a project with no GitHub repo', () => {
  it('makes a git repo with one commit, so new worktrees work', async () => {
    h = await harness()
    const p = await h.ok('project.add', { name: 'Side idea', empty: true })
    expect(p).toMatchObject({ name: 'Side idea', repoUrl: null, defaultBranch: 'main' })
    expect(existsSync(join(p.repoPath, '.git'))).toBe(true)
    expect(existsSync(join(p.repoPath, 'NOTES.md'))).toBe(true)
    const wt = await h.ok('worktree.create', { projectId: p.id })
    expect(existsSync(wt.path)).toBe(true)
  })

  it('takes exactly one source', async () => {
    h = await harness()
    const r = await h.call('project.add', { name: 'X', empty: true, repoUrl: 'https://github.com/a/b.git' })
    expect(r.status).toBe('error')
  })
})

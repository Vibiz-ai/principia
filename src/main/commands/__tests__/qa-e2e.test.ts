/**
 * End-to-end QA of the whole feat/cli-first branch (every phase together, CLI-FIRST.md §1-§13). Found driving a built,
 * isolated instance (temp HIVE_USER_DATA, HIVE_DEV_FOUNDER_CLI=1) with the real `principia` CLI and `principia mcp` from
 * shell sessions in two businesses (Acme, Beta) and General, from the founder's terminal and from the window's command
 * door. Each `it.fails` states what the design asks for; flip it to `it` once its bug is fixed. Live reproductions are
 * in the comments.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Caller, CallResult } from '../../../shared/commands/types'
import type { CliHost } from '../composite/cli'
import { FOUNDER_CLI } from '../../../shared/commands/types'
import { AGENT_A, CO_A, makeFixture, nativeOk, row } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)

function git(cwd: string, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'user.email=qa@example.com', '-c', 'user.name=qa', ...args], { cwd }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    )
  })
}

const host = (o: Partial<Omit<CliHost, 'appVersion'>>): Omit<CliHost, 'appVersion'> => ({ sleep: async () => undefined, ...o })

d('§11 worktree diff: the work an agent did in its worktree is in its diff', () => {
  // live: an Acme agent ran `principia worktree create acme-app --title "QA worktree" --prompt "Create a file named
  // qa.txt containing the word hello"`; the task's Claude did it (`git -C <worktree> status --short` = `?? qa.txt`) and
  // the task went to review. `principia worktree diff wt_… --json` then answered `"result": []`, so whoever reviews the
  // work through the CLI or MCP (General, the founder's terminal) sees no change at all. composite/cli.ts
  // 'worktree.diff' runs `git diff --numstat <base>` and `git diff <base>`, which never list untracked files: every file
  // an agent creates and has not committed is invisible.
  it('a new file the agent created (untracked) is listed with its patch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-wt-diff-'))
    try {
      await git(dir, 'init', '-q')
      fs.writeFileSync(path.join(dir, 'README.md'), '# app\n')
      await git(dir, 'add', '.')
      await git(dir, 'commit', '-qm', 'init')
      const base = (await git(dir, 'rev-parse', 'HEAD')).stdout.trim()
      fs.writeFileSync(path.join(dir, 'qa.txt'), 'hello\n')
      const f = makeFixture({ cli: host({ exec: (_file, args, cwd) => git(cwd, ...args), worktreeBaseSha: () => base }) })
      row(f.db, 'repos', { id: 'repo_acme', name: 'acme-app', path: dir, added_at: 'x' })
      row(f.db, 'company_repos', { repo_id: 'repo_acme', company_id: CO_A })
      row(f.db, 'worktrees', { id: 'wt_one', run_id: 'task_parent', repo_id: 'repo_acme', repo_path: dir, path: dir, branch: 'hive/x', base: 'main', status: 'active', created_at: 'x' })
      f.handlers.set('worktrees:list', () => [{ id: 'wt_one', path: dir, branch: 'hive/x', status: 'active' }])
      const r = await f.layer.call({ v: 1, command: ['worktree', 'diff'], args: { id: 'wt_one' } }, as(FOUNDER_CLI))
      expect(code(r)).toBe('ok')
      const files = (r as { result: { path: string; patch: string | null }[] }).result
      expect(files.map((x) => x.path)).toContain('qa.txt')
      expect(files.find((x) => x.path === 'qa.txt')!.patch).toContain('+hello')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

d('§5: an approval card is only raised for a call that can run once approved', () => {
  // live: the Acme agent ran `principia worktree remove --id wt_wlvlrxp4n0` (the worktree its `worktree create` made):
  // exit 3, an approval card "An agent in Acme wants to remove a worktree" in Needs you. The founder approved it; the
  // stored call then failed: `request show` = failed, `conflict: This worktree belongs to a task. Remove it from the
  // task (Remove Worktree…).` (worktrees.ts). The founder's click did nothing and the agent learns only afterwards that
  // it should have used `task work remove`. The same answer should come before the card (exit 1, no card).
  it.fails('worktree remove of a task\'s worktree is refused before a card is raised', async () => {
    const f = makeFixture({ cli: host({}) })
    row(f.db, 'repos', { id: 'repo_acme', name: 'acme-app', path: '/tmp/acme', added_at: 'x' })
    row(f.db, 'company_repos', { repo_id: 'repo_acme', company_id: CO_A })
    row(f.db, 'worktrees', { id: 'wt_task', run_id: 'task_parent', repo_id: 'repo_acme', repo_path: '/tmp/acme', path: '/tmp/acme-wt', branch: 'hive/x', base: 'main', status: 'active', created_at: 'x' })
    f.handlers.set('worktrees:remove', () => {
      throw Object.assign(new Error('This worktree belongs to a task. Remove it from the task (Remove Worktree…).'), { code: 'conflict' })
    })
    const r = await f.layer.call({ v: 1, command: ['worktree', 'remove'], args: { id: 'wt_task' }, requestId: 'qa-wtrm-task-0001' }, as(AGENT_A))
    expect(code(r)).not.toBe('waiting_for_you')
  })
})

import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FakeClock, gitRepo, type Harness, harness, pairPhone } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

describe('worktrees', () => {
  it('one worktree per task, each with its own branch and port', async () => {
    h = await harness({ config: { portRange: [41000, 41001] } })
    const p = await h.ok('project.add', { name: 'Repo', path: gitRepo(h.dir) })
    expect(p.defaultBranch).toBe('main')
    expect(existsSync(p.notesPath)).toBe(true)
    const [w1, w2] = await Promise.all([h.ok('worktree.create', { projectId: p.id }), h.ok('worktree.create', { projectId: p.id, branch: 'feature/x' })])
    expect(new Set([w1.port, w2.port])).toEqual(new Set([41000, 41001]))
    expect(existsSync(join(w1.path, 'README.md'))).toBe(true)
    expect(w2.branch).toBe('feature/x')
    expect(w1.baseRef).toBe('main')
    const full = (await h.call('worktree.create', { projectId: p.id })) as any
    expect(full.error.code).toBe('limit_exceeded')
  })

  it('agent.launch makes a fresh worktree and puts its port in PORT', async () => {
    h = await harness()
    const p = await h.ok('project.add', { name: 'Repo', path: gitRepo(h.dir) })
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'add a login page' })
    const wt = (await h.ok('worktree.list', { projectId: p.id })).items[0]
    expect(a.worktreeId).toBe(wt.id)
    expect(wt.branch).toMatch(/^principia\/add-a-login-page-/)
    expect(h.daemon.last()).toMatchObject({ cwd: wt.path })
    expect(h.daemon.last().env.PORT).toBe(String(wt.port))
  })

  it('removing needs presence, is refused while an agent runs, and frees the port', async () => {
    h = await harness()
    const phone = await pairPhone(h)
    const p = await h.ok('project.add', { name: 'Repo', path: gitRepo(h.dir) })
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'x' })
    const decide = async (cmd: string, args: unknown) => {
      const pending = (await h.call(cmd, args)) as any
      await h.ok('approval.decide', { approvalId: pending.approval.id, decision: 'approve', presence: phone.prove(pending.approval.id) })
      await new Promise((r) => setTimeout(r, 50))
      return h.srv.core.db.get<{ response: string }>('SELECT response FROM idempotency WHERE approval_id = :a', { a: pending.approval.id })!.response
    }
    expect(await decide('worktree.remove', { worktreeId: a.worktreeId })).toContain('conflict')
    await h.ok('agent.stop', { agentId: a.id })
    await new Promise((r) => setTimeout(r, 10))
    expect(await decide('worktree.remove', { worktreeId: a.worktreeId })).toContain('"status":"ok"')
    const wt = (await h.ok('worktree.list', { includeRemoved: true })).items[0]
    expect(wt.removedAt).not.toBeNull()
    expect(existsSync(wt.path)).toBe(false)
  })

  it('cleans up old worktrees whose agents ended, but never ones with changes', async () => {
    h = await harness({ clock: new FakeClock('2026-12-01T08:00:00.000Z'), config: { worktreeRetentionDays: 7 } })
    const p = await h.ok('project.add', { name: 'Repo', path: gitRepo(h.dir) })
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'clean one' })
    const b = await h.ok('agent.launch', { projectId: p.id, prompt: 'dirty one' })
    await h.ok('agent.stop', { agentId: a.id })
    await h.ok('agent.stop', { agentId: b.id })
    writeFileSync(join(h.srv.services.worktrees.get(b.worktreeId).path, 'wip.txt'), 'unsaved')
    h.clock.set('2026-12-10T08:00:00.000Z')
    const removed = await h.srv.services.worktrees.cleanup(h.clock.now())
    expect(removed).toEqual([a.worktreeId])
  })
})

import { describe, expect, it } from 'vitest'
import { COMMANDS, COMMAND_NAMES, getCommand, isCommandName, scopeAllows } from '../src/index.ts'

describe('command registry', () => {
  it('has no duplicate names', () => {
    const seen = new Set<string>()
    const dups = COMMAND_NAMES.filter((n) => (seen.has(n) ? true : (seen.add(n), false)))
    expect(dups).toEqual([])
    expect(seen.size).toBe(COMMANDS.length)
  })

  it('names are dotted lowercase and every spec is complete', () => {
    for (const c of COMMANDS) {
      expect(c.name).toMatch(/^[a-z]+(\.[a-z]+)*$/)
      expect(c.summary.length).toBeGreaterThan(5)
      expect(typeof c.args.safeParse).toBe('function')
      expect(typeof c.result.safeParse).toBe('function')
      expect(['public', 'guest', 'agent', 'owner']).toContain(c.scope)
      expect(['none', 'agent', 'presence']).toContain(c.approval)
      if (!c.mutates) expect(c.idempotent).toBe(true)
      if (c.approval === 'presence') expect(c.mutates).toBe(true)
    }
  })

  it('covers every area of the spec', () => {
    const want = [
      'status',
      'project.list', 'project.add',
      'worktree.create', 'worktree.remove',
      'agent.launch', 'agent.send', 'agent.read', 'agent.subagents', 'agent.wait', 'agent.stop', 'agent.resume', 'agent.list', 'agent.report',
      'terminal.take',
      'approval.list', 'approval.decide',
      'inbox.list', 'inbox.resolve',
      'routine.create', 'routine.preview', 'routine.run',
      'device.pair.start', 'device.pair.complete', 'device.revoke', 'push.register',
      'invite.create', 'invite.accept', 'contact.update', 'contact.revoke', 'peer.send', 'share.create',
      'backup.run', 'backup.drill',
      'queue.pause', 'queue.resume',
      'runtime.pin', 'runtime.rollback',
      'import.plan', 'import.routine',
      'audit.list',
    ]
    for (const n of want) expect(isCommandName(n), n).toBe(true)
  })

  it('only pairing completion is public', () => {
    expect(COMMANDS.filter((c) => c.scope === 'public').map((c) => c.name)).toEqual(['device.pair.complete'])
  })

  it('fills defaults when parsing args', () => {
    const launch = getCommand('agent.launch')!
    const a = launch.args.parse({ projectId: 'prj_01JF0000000000000000000000', prompt: 'fix the bug' }) as Record<string, unknown>
    expect(a.cli).toBe('claude')
    expect(a.worktree).toBe('new')
    const wait = getCommand('agent.wait')!.args.parse({ agentId: 'agt_01JF0000000000000000000000' }) as Record<string, unknown>
    expect(wait.timeoutS).toBe(300)
    expect(wait.until).not.toContain('busy')
  })

  it('rejects bad args', () => {
    expect(getCommand('project.add')!.args.safeParse({ name: 'x' }).success).toBe(false)
    expect(getCommand('project.add')!.args.safeParse({ name: 'x', path: '/a', repoUrl: 'git@x' }).success).toBe(false)
    expect(getCommand('status')!.args.safeParse({ extra: 1 }).success).toBe(false)
    expect(getCommand('agent.get')!.args.safeParse({ agentId: 'prj_01JF0000000000000000000000' }).success).toBe(false)
  })

  it('orders scopes by power', () => {
    expect(scopeAllows('owner', 'agent')).toBe(true)
    expect(scopeAllows('agent', 'owner')).toBe(false)
    expect(scopeAllows('guest', 'guest')).toBe(true)
    expect(scopeAllows('guest', 'agent')).toBe(false)
  })
})

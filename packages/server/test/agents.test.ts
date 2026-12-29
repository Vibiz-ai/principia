import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closingQuestion } from '../src/question.ts'
import { agentCaller, FakeClock, flush, gitRepo, type Harness, harness, hook, project, transcriptFile } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

async function launch(h: Harness, over: Record<string, unknown> = {}) {
  const p = (over.project as any) ?? (await project(h))
  delete over.project
  const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'fix the bug', worktree: 'main', ...over })
  return { p, a }
}
const state = (h: Harness, id: string) => h.srv.services.agents.get(id)

describe('launch', () => {
  it('spawns the real CLI through the daemon with hooks, env, token, port and a memory cap', async () => {
    h = await harness()
    const p = await project(h)
    await h.ok('project.env.set', { projectId: p.id, key: 'DATABASE_URL', value: 'postgres://u:hunter2secret@db/x' })
    const { a } = await launch(h, { project: p, limits: { memoryMaxMb: 2048 }, model: 'opus' })
    const spec = h.daemon.last()
    expect(spec.file).toBe('claude')
    expect(spec.procId).toBe(`${a.id}-g1`)
    expect(spec.memoryMaxMb).toBe(2048)
    expect(spec.cwd).toBe(p.repoPath)
    expect(spec.args).toContain('--settings')
    expect(spec.args.slice(spec.args.indexOf('--session-id'), spec.args.indexOf('--session-id') + 2)).toEqual(['--session-id', a.sessionId])
    expect(spec.args).toContain('opus')
    expect(spec.args.at(-1)).toBe('fix the bug')
    expect(spec.env).toMatchObject({ DATABASE_URL: 'postgres://u:hunter2secret@db/x', PRINCIPIA_AGENT_ID: a.id, PRINCIPIA_PROJECT_ID: p.id })
    expect(spec.env.PRINCIPIA_TOKEN!.length).toBeGreaterThanOrEqual(43)
    // every agent has its own folder for what it makes ($ARTIFACTS_DIR in v1 prompts)
    expect(spec.env.ARTIFACTS_DIR).toBe(join(h.dir, 'artifacts', a.id))
    expect(existsSync(spec.env.ARTIFACTS_DIR!)).toBe(true)
    expect(h.srv.resolveBearer(spec.env.PRINCIPIA_TOKEN!)).toMatchObject({ kind: 'agent' })
    const settings = JSON.parse(readFileSync(spec.args[spec.args.indexOf('--settings') + 1]!, 'utf8'))
    expect(Object.keys(settings.hooks)).toEqual(expect.arrayContaining(['SessionStart', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'PreCompact', 'SessionEnd']))
    expect(settings.hooks.Stop[0].hooks[0].command).toBe('principia hook Stop')
    // the CLI arms PermissionRequest's long wait from argv
    expect(settings.hooks.PermissionRequest[0].hooks[0].command).toBe('principia hook PermissionRequest')
    expect(settings.hooks.PermissionRequest[0].hooks[0].timeout).toBeGreaterThan(600)
    // the secret never reached a log line
    expect(h.logs.join('')).not.toContain('hunter2secret')
    expect(a).toMatchObject({ state: 'busy', cli: 'claude', parentId: null, origin: { kind: 'owner' } })
    const runs = await h.ok('run.list', { agentId: a.id })
    expect(runs.items[0]).toMatchObject({ status: 'running', trigger: 'manual' })
  })

  it('sandboxed agents get no project env', async () => {
    h = await harness()
    const p = await project(h)
    await h.ok('project.env.set', { projectId: p.id, key: 'API_TOKEN', value: 'tok_abcdef' })
    const seen: Record<string, string>[] = []
    await h.srv.services.agents.launch({
      projectId: p.id,
      prompt: 'x',
      cli: 'claude',
      worktree: 'main',
      origin: { kind: 'owner', deviceId: null },
      trigger: 'peer',
      sandboxed: true,
      sandboxSpawn: (env) => {
        seen.push(env)
        return { file: '/usr/bin/bwrap', args: ['--bind', '/wt', '/work', '--', 'claude'], cwd: '/wt', env: { HOME: '/home/peer' } }
      },
    })
    expect(seen[0]!.API_TOKEN).toBeUndefined()
    const spec = h.daemon.last()
    expect(spec.file).toBe('/usr/bin/bwrap')
    expect(spec.env.API_TOKEN).toBeUndefined()
    // the CLI args follow the sandbox's own; settings go inline (nothing of the host is visible inside)
    expect(spec.args.slice(0, 5)).toEqual(['--bind', '/wt', '/work', '--', 'claude'])
    expect(spec.args).toContain('--session-id')
    expect(JSON.parse(spec.args[spec.args.indexOf('--settings') + 1]!).hooks.Stop).toBeDefined()
  })

  it('a sandboxed agent without its sandbox never starts', async () => {
    h = await harness()
    const p = await project(h)
    await expect(
      h.srv.services.agents.launch({ projectId: p.id, prompt: 'x', cli: 'claude', worktree: 'main', origin: { kind: 'owner', deviceId: null }, trigger: 'peer', sandboxed: true }),
    ).rejects.toMatchObject({ code: 'sandbox_violation' })
  })

  it('codex agents get notify wired to principia', async () => {
    h = await harness()
    await launch(h, { cli: 'codex' })
    const spec = h.daemon.last()
    expect(spec.file).toBe('codex')
    expect(spec.args.slice(0, 2)).toEqual(['-c', 'notify=["principia","notify"]'])
  })

  it('one agent at a time in the main checkout', async () => {
    h = await harness()
    const { p } = await launch(h)
    const r = (await h.call('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' })) as any
    expect(r.error.code).toBe('conflict')
  })
})

describe('state from hooks', () => {
  it('moves through the states and puts questions and failures in the inbox', async () => {
    h = await harness()
    const { a } = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    expect(state(h, a.id).state).toBe('idle')
    await hook(h, a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'more' })
    expect(state(h, a.id).state).toBe('busy')
    await hook(h, a.id, { hook_event_name: 'PreCompact', trigger: 'auto' })
    expect(state(h, a.id).state).toBe('compacting')
    await hook(h, a.id, { hook_event_name: 'Notification', message: 'Which database?', notification_type: 'idle_prompt' })
    expect(state(h, a.id)).toMatchObject({ state: 'needs_input', stateDetail: 'Which database?' })
    const inbox = await h.ok('inbox.list', {})
    expect(inbox.items.some((i: any) => i.kind === 'needs_input' && i.agentId === a.id)).toBe(true)
    await hook(h, a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'postgres' })
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'needs_input')).toBe(false)
  })

  it('a turn that ends with a question asks; one that does not is just over', async () => {
    h = await harness()
    const { a } = await launch(h)
    const idle = { hook_event_name: 'Notification', message: 'Claude is waiting for your input', notification_type: 'idle_prompt' }
    await hook(h, a.id, { hook_event_name: 'Stop', last_assistant_message: 'All tests pass.\n\nThe PR is open. Want me to **merge** it?' })
    expect(state(h, a.id)).toMatchObject({ state: 'idle', stateDetail: 'Want me to merge it?' })
    await hook(h, a.id, idle)
    expect(state(h, a.id)).toMatchObject({ state: 'needs_input', stateDetail: 'Want me to merge it?' })
    expect((await h.ok('inbox.list', {})).items.find((i: any) => i.agentId === a.id).body).toBe('Want me to merge it?')
    await hook(h, a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'yes' })
    await hook(h, a.id, { hook_event_name: 'Stop', last_assistant_message: 'Merged. Is it live? Yes, checked.\n\nNothing else to do.' })
    expect(state(h, a.id)).toMatchObject({ state: 'idle', stateDetail: null })
    // marked done before the notice: the same question does not bring it back
    await hook(h, a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'x' })
    await hook(h, a.id, { hook_event_name: 'Stop', last_assistant_message: 'Deploy?' })
    await h.ok('agent.clear', { agentId: a.id })
    await hook(h, a.id, idle)
    expect(state(h, a.id).clearedAt).not.toBeNull()
  })

  it('finds the closing question', () => {
    expect(closingQuestion('Done.\n\n1. A\n2. Which one do you want?')).toBe('Which one do you want?')
    expect(closingQuestion('Shall I go on? Otherwise I wait.')).toBe('Shall I go on?')
    expect(closingQuestion('See https://x.dev/a?b=1 and `a ? b : c`.')).toBeNull()
    expect(closingQuestion('Why?\n\n```\nls\n```')).toBeNull()
    expect(closingQuestion('¿Lo publico?')).toBe('¿Lo publico?')
    expect(closingQuestion(null)).toBeNull()
  })

  it('chats of an archived project leave the list unless the project is named', async () => {
    h = await harness()
    const { p, a } = await launch(h)
    await h.ok('agent.stop', { agentId: a.id })
    await h.ok('project.archive', { projectId: p.id })
    expect((await h.ok('agent.list', {})).items.some((x: any) => x.id === a.id)).toBe(false)
    expect((await h.ok('agent.list', { projectId: p.id })).items.some((x: any) => x.id === a.id)).toBe(true)
  })

  it('a question goes away when the agent ends or idles without an answer', async () => {
    h = await harness()
    const { a } = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Notification', message: 'Which database?', notification_type: 'idle_prompt' })
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'needs_input' && i.agentId === a.id)).toBe(true)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'needs_input' && i.agentId === a.id)).toBe(false)
    await hook(h, a.id, { hook_event_name: 'Notification', message: 'Again?', notification_type: 'idle_prompt' })
    await h.ok('agent.stop', { agentId: a.id })
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'needs_input' && i.agentId === a.id)).toBe(false)
  })

  it('a PermissionRequest waits for the owner and answers the hook', async () => {
    h = await harness()
    const { a } = await launch(h)
    const reply = hook(h, a.id, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } })
    await flush()
    expect(state(h, a.id).state).toBe('needs_permission')
    const [ap] = (await h.ok('approval.list', { status: ['pending'] })).items
    expect(ap).toMatchObject({ kind: 'permission', agentId: a.id })
    expect(ap.detail).toContain('rm -rf build')
    await h.ok('approval.decide', { approvalId: ap.id, decision: 'approve' })
    expect(await reply).toEqual({ ok: true, permission: { behavior: 'allow' } })
    expect(state(h, a.id).state).toBe('busy')

    const reply2 = hook(h, a.id, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'curl evil' } })
    await flush()
    const [ap2] = (await h.ok('approval.list', { status: ['pending'] })).items
    await h.ok('approval.decide', { approvalId: ap2.id, decision: 'deny', note: 'no network' })
    expect(await reply2).toEqual({ ok: true, permission: { behavior: 'deny', message: 'no network' } })
  })

  it.each(['Agent', 'Task', 'EnterWorktree'])('starting subagents never asks the owner (%s)', async (tool) => {
    h = await harness()
    const { a } = await launch(h)
    expect(await hook(h, a.id, { hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: {} })).toEqual({ ok: true, permission: { behavior: 'allow' } })
    expect(state(h, a.id).state).toBe('busy')
    expect((await h.ok('approval.list', {})).items).toEqual([])
    expect((await h.ok('inbox.list', {})).items).toEqual([])
  })

  it('reads the Claude transcript file into the transcript', async () => {
    h = await harness()
    const { a } = await launch(h)
    const t = transcriptFile(h, a.id)
    writeFileSync(
      t,
      [
        { type: 'user', message: { role: 'user', content: 'fix the bug' } },
        { type: 'assistant', message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'file body' }] } },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n{"type":"assistant","partial',
    )
    await hook(h, a.id, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, transcript_path: t })
    const r = await h.ok('agent.read', { agentId: a.id })
    expect(r.items.map((i: any) => [i.role, i.toolName])).toEqual([
      ['user', null],
      ['assistant', null],
      ['tool_use', 'Read'],
      ['tool_result', null],
    ])
    appendFileSync(t, '":1}\n')
    await hook(h, a.id, { hook_event_name: 'Stop', transcript_path: t })
    expect((await h.ok('agent.read', { agentId: a.id, after: 3 })).items).toHaveLength(0)
  })
})

describe('messages, report, stop, exit', () => {
  it('a message to a busy agent waits for its turn to end; to an idle one it is typed in', async () => {
    h = await harness()
    const { a } = await launch(h)
    const proc = () => h.daemon.procs.get(`${a.id}-g1`)!
    expect((await h.ok('agent.send', { agentId: a.id, text: 'also update docs' })).delivery).toBe('queued')
    expect(proc().written).toHaveLength(0)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    expect(proc().written[0]).toContain('also update docs')
    await new Promise((r) => setTimeout(r, 200))
    expect(proc().written.at(-1)).toBe('\r')
    await hook(h, a.id, { hook_event_name: 'Stop' })
    const other = await h.ok('agent.launch', { projectId: a.projectId, prompt: 'x', worktree: 'main' }).catch(() => null)
    expect(other).toBeNull()
    const res = await h.ok('agent.send', { agentId: a.id, text: 'hi' })
    expect(res.delivery).toBe('delivered')
  })

  it('agent.report ends the agent when its turn ends', async () => {
    h = await harness()
    const { a } = await launch(h)
    const me = agentCaller(h, a.id)
    await h.ok('agent.report', { status: 'done', summary: 'fixed in abc123' }, { caller: me })
    expect(state(h, a.id).state).toBe('busy')
    await hook(h, a.id, { hook_event_name: 'Stop' })
    await flush()
    expect(state(h, a.id)).toMatchObject({ state: 'done', stateReason: 'reported', report: 'fixed in abc123' })
    expect((await h.ok('run.list', { agentId: a.id })).items[0].status).toBe('succeeded')
    expect(() => h.srv.resolveBearer(h.daemon.spawns[0]!.env.PRINCIPIA_TOKEN!)).toThrow(/ended/)
  })

  it('an agent killed by its memory cap fails alone', async () => {
    h = await harness()
    const p = await project(h)
    const { a } = await launch(h, { project: p })
    const p2 = await project(h, 'Other')
    const { a: b } = await launch(h, { project: p2 })
    h.daemon.exit(`${a.id}-g1`, { code: null, signal: 9, oom: true })
    await flush()
    expect(state(h, a.id)).toMatchObject({ state: 'failed', stateReason: 'memory_cap' })
    expect(state(h, b.id).state).toBe('busy')
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'failed' && i.agentId === a.id)).toBe(true)
  })

  it('stop ends the process; a clean exit is done, an error exit failed', async () => {
    h = await harness()
    const p = await project(h)
    const { a } = await launch(h, { project: p })
    const stopped = await h.ok('agent.stop', { agentId: a.id })
    expect(stopped).toMatchObject({ state: 'done', stateReason: 'stopped' })
    await flush()
    expect(h.daemon.procs.has(`${a.id}-g1`)).toBe(false) // released after exit
    const { a: b } = await launch(h, { project: p })
    h.daemon.exit(`${b.id}-g1`, { code: 1 })
    await flush()
    expect(state(h, b.id)).toMatchObject({ state: 'failed', stateReason: 'exit_error' })
  })
})

describe('restarts and reboots', () => {
  it('killing principiad mid-task loses nothing: it re-attaches and its log has no gap and no double', async () => {
    h = await harness()
    const { a } = await launch(h)
    const procId = `${a.id}-g1`
    h.daemon.output(procId, 'line 1\n')
    h.daemon.output(procId, 'line 2\n')
    await new Promise((r) => setTimeout(r, 1100)) // the mark is sent
    h.daemon.output(procId, 'line 3\n') // after the last mark: not yet marked
    await h.restart()
    h.daemon.output(procId, 'line 4\n')
    await flush()
    const log = readFileSync(h.srv.services.agents.terminalLogPath(a.id)!, 'utf8')
    expect(log).toBe('line 1\nline 2\nline 3\nline 4\n')
    expect(state(h, a.id).state).toBe('busy')
  })

  it('an exit that happened while principiad was down is handled on start', async () => {
    h = await harness()
    const { a } = await launch(h)
    await h.srv.close()
    h.daemon.exit(`${a.id}-g1`, { code: 0 })
    await h.restart().catch(() => undefined)
    expect(state(h, a.id).state).toBe('done')
  })

  it('after a reboot mid-task agents resume with claude --resume and a note; idle ones wait', async () => {
    h = await harness()
    const p = await project(h)
    const p2 = await project(h, 'Two')
    const { a } = await launch(h, { project: p })
    const { a: idle } = await launch(h, { project: p2 })
    await hook(h, idle.id, { hook_event_name: 'Stop' })
    await h.srv.close()
    h.daemon.reboot()
    await h.restart().catch(() => undefined)
    const resumed = h.daemon.spawns.find((s) => s.procId === `${a.id}-g2`)!
    expect(resumed.args).toContain('--resume')
    expect(resumed.args[resumed.args.indexOf('--resume') + 1]).toBe(a.sessionId)
    expect(resumed.args.at(-1)).toMatch(/server restarted/)
    expect(state(h, a.id).state).toBe('busy')
    expect(state(h, idle.id)).toMatchObject({ state: 'interrupted', stateReason: 'reboot' })
    // a message to the interrupted one resumes it
    expect((await h.ok('agent.send', { agentId: idle.id, text: 'go on' })).delivery).toBe('resumed')
    expect(h.daemon.last().procId).toBe(`${idle.id}-g2`)
  })
})

describe('limits and account problems', () => {
  it('wall time and the stuck detector', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T08:00:00.000Z') })
    const p = await project(h)
    const { a } = await launch(h, { project: p, limits: { stuckAfterMin: 10, wallTimeMin: 600 } })
    h.clock.advance(11 * 60_000)
    await h.srv.tick(h.clock.now())
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'stuck' && i.agentId === a.id)).toBe(true)
    h.clock.advance(10 * 60_000)
    await h.srv.tick(h.clock.now())
    expect(state(h, a.id)).toMatchObject({ state: 'failed', stateReason: 'stuck' })
    const failed = async () => (await h!.ok('inbox.list', { unresolvedOnly: true })).items.some((i: any) => i.kind === 'failed' && i.agentId === a.id)
    expect(await failed()).toBe(true)
    // it works again: the warning goes away by itself
    await flush()
    expect((await h.ok('agent.send', { agentId: a.id, text: 'go on' })).delivery).toBe('resumed')
    expect(state(h, a.id).state).toBe('busy')
    expect(await failed()).toBe(false)

    const p2 = await project(h, 'Two')
    const { a: b } = await launch(h, { project: p2, limits: { wallTimeMin: 30 } })
    for (let i = 0; i < 4; i++) {
      h.clock.advance(9 * 60_000)
      await hook(h, b.id, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} })
      await h.srv.tick(h.clock.now())
    }
    expect(state(h, b.id)).toMatchObject({ state: 'failed', stateReason: 'wall_time' })
  })

  it('a usage limit in the transcript pauses the queue, tells the owner once, and resumes after the reset', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T08:00:00.000Z') })
    const { a } = await launch(h)
    const t = transcriptFile(h, a.id)
    const reset = Math.floor(Date.parse('2026-12-18T11:00:00.000Z') / 1000)
    writeFileSync(t, JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: `Claude AI usage limit reached|${reset}` }] } }) + '\n')
    await hook(h, a.id, { hook_event_name: 'Stop', transcript_path: t })
    await flush()
    expect(await h.ok('queue.status', {})).toMatchObject({ paused: true, reason: 'usage_limit', resumeAt: '2026-12-18T11:00:00.000Z' })
    expect(state(h, a.id)).toMatchObject({ state: 'interrupted', stateReason: 'usage_limit' })
    const items = (await h.ok('inbox.list', {})).items.filter((i: any) => i.kind === 'usage_limit')
    expect(items).toHaveLength(1)
    h.clock.set('2026-12-18T11:00:01.000Z')
    await h.srv.tick(h.clock.now())
    await flush()
    expect((await h.ok('queue.status', {})).paused).toBe(false)
    expect(h.daemon.last().procId).toBe(`${a.id}-g2`)
    expect(state(h, a.id).state).toBe('busy')
  })

  it('a logged-out CLI found in the exit output pauses the queue without a reset time', async () => {
    h = await harness()
    const { a } = await launch(h)
    h.daemon.output(`${a.id}-g1`, '\u001b[31mInvalid API key · Please run /login\u001b[0m\n')
    h.daemon.exit(`${a.id}-g1`, { code: 1 })
    await flush()
    expect(await h.ok('queue.status', {})).toMatchObject({ paused: true, reason: 'login_expired', resumeAt: null })
    expect(state(h, a.id)).toMatchObject({ state: 'interrupted', stateReason: 'login_expired' })
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'login_expired')).toBe(true)
  })

  it('a daily budget stops the agent once its cost passes it', async () => {
    h = await harness({ config: { prices: { 'claude-x': { inputPerMTok: 1_000_000, outputPerMTok: 0 } } } })
    const { a } = await launch(h, { limits: { dailyBudgetUsd: 5 } })
    const t = transcriptFile(h, a.id)
    writeFileSync(t, JSON.stringify({ type: 'assistant', message: { model: 'claude-x-1', content: [{ type: 'text', text: 'working on it, this is a long enough message to not be an error line' }], usage: { input_tokens: 6, output_tokens: 1 } } }) + '\n')
    await hook(h, a.id, { hook_event_name: 'PostToolUse', tool_name: 'x', tool_input: {}, transcript_path: t })
    await flush()
    expect(state(h, a.id)).toMatchObject({ state: 'failed', stateReason: 'budget' })
    expect(state(h, a.id).costUsdToday).toBe(6)
  })

  it('counts the cost of a message once, though it is written as several lines', async () => {
    h = await harness({ config: { prices: { 'claude-x': { inputPerMTok: 1_000_000, outputPerMTok: 1_000_000 } } } })
    const { a } = await launch(h)
    const t = transcriptFile(h, a.id)
    const line = (id: string, out: number) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-x-1', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 2, output_tokens: out } } }) + '\n'
    const read = async (text: string) => {
      appendFileSync(t, text)
      await hook(h!, a.id, { hook_event_name: 'PostToolUse', tool_name: 'x', tool_input: {}, transcript_path: t })
      return state(h!, a.id).costUsdToday
    }
    expect(await read(line('m1', 1) + line('m1', 1))).toBe(3)
    // the rest of the same message comes with a later read, its last line with the final count
    expect(await read(line('m1', 4))).toBe(6)
    expect(await read(line('m2', 1))).toBe(9)
  })
})

describe('worktrees for agents', () => {
  it('existsSync sanity: agent dir holds settings', async () => {
    h = await harness()
    const { a } = await launch(h)
    expect(existsSync(join(h.dir, 'agents', a.id, 'settings.json'))).toBe(true)
  })

  it('denies the terminal-only question tool and tells the agent to ask in chat', async () => {
    const { readFileSync } = await import('node:fs')
    h = await harness()
    const { a } = await launch(h)
    const settings = JSON.parse(readFileSync(join(h.dir, 'agents', a.id, 'settings.json'), 'utf8'))
    expect(settings.permissions.deny).toContain('AskUserQuestion')
    // pictures in messages and the project's notes open without asking, and only for reading
    expect(settings.permissions.allow).toEqual([expect.stringMatching(/^Read\(\/\/.+\/images\/\*\*\)$/), expect.stringMatching(/^Read\(\/\/.+\.md\)$/)])
    expect(h.daemon.last().args.join(' ')).toContain('write the question')
  })
})

describe('claude trust and permission mode', () => {
  it('marks the repo trusted once, keeps other keys, and skips an unreadable file', async () => {
    const { mkdtempSync, writeFileSync, readFileSync, statSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { ensureClaudeTrust } = await import('../src/claude-trust.ts')
    const dir = mkdtempSync(join(tmpdir(), 'trust-'))
    const p = join(dir, '.claude.json')
    writeFileSync(p, JSON.stringify({ oauthAccount: { x: 1 }, projects: { '/a': { allowedTools: ['x'] } } }), { mode: 0o600 })
    expect(ensureClaudeTrust(p, '/a')).toBe('written')
    expect(ensureClaudeTrust(p, '/a')).toBe('already')
    const j = JSON.parse(readFileSync(p, 'utf8'))
    expect(j.oauthAccount).toEqual({ x: 1 })
    expect(j.projects['/a']).toEqual({ allowedTools: ['x'], hasTrustDialogAccepted: true })
    expect(statSync(p).mode & 0o777).toBe(0o600)
    writeFileSync(p, '{not json')
    expect(ensureClaudeTrust(p, '/b')).toBe('skipped')
    expect(readFileSync(p, 'utf8')).toBe('{not json')
    expect(ensureClaudeTrust(null, '/b')).toBe('skipped')
  })
})

describe('launch: trust and --permission-mode', () => {
  it('trusts the repo in Claude Code, passes the mode (server default or per launch), and a worker inherits its parent', async () => {
    const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const cj = join(mkdtempSync(join(tmpdir(), 'cj-')), '.claude.json')
    writeFileSync(cj, '{}', { mode: 0o600 })
    h = await harness({ config: { claudeJsonPath: cj, permissionMode: 'acceptEdits' } })
    const p = await project(h)
    const { a } = await launch(h, { project: p })
    const mode = (args: string[]) => (args.includes('--permission-mode') ? args[args.indexOf('--permission-mode') + 1] : null)
    expect(mode(h.daemon.last().args)).toBe('acceptEdits')
    expect(a.permissionMode).toBe('acceptEdits')
    expect(JSON.parse(readFileSync(cj, 'utf8')).projects[p.repoPath]).toEqual({ hasTrustDialogAccepted: true })
    // the mode goes before '--': it is a flag, not part of the prompt
    const args = h.daemon.last().args
    expect(args.indexOf('--permission-mode')).toBeLessThan(args.indexOf('--'))

    const p2 = await h.ok('project.add', { name: 'Git', path: gitRepo(h.dir) })
    const { a: b } = await launch(h, { project: p2, permissionMode: 'default' })
    expect(mode(h.daemon.last().args)).toBe('default')
    // a worker asking for bypass still runs as its parent does
    const w = await h.ok('agent.launch', { projectId: p2.id, prompt: 'sub task', worktree: 'new', permissionMode: 'bypassPermissions' }, { caller: agentCaller(h, b.id) })
    expect(w.permissionMode).toBe('default')
    expect(mode(h.daemon.last().args)).toBe('default')
  })

  it('no mode anywhere: no --permission-mode flag', async () => {
    h = await harness()
    await launch(h)
    expect(h.daemon.last().args).not.toContain('--permission-mode')
  })
})

describe('a launch that cannot start', () => {
  it('throws away its new worktree and branch, so a retry leaves nothing behind', async () => {
    const { execFileSync } = await import('node:child_process')
    h = await harness()
    const repo = gitRepo(h.dir)
    const p = await h.ok('project.add', { name: 'Git', path: repo })
    h.daemon.up = false
    const r = await h.call('agent.launch', { projectId: p.id, prompt: 'go', worktree: 'new', name: 'retry-me' }, {})
    expect(r.status).toBe('error')
    const wts = await h.ok('worktree.list', { projectId: p.id })
    expect(wts.items.filter((w: any) => !w.removedAt)).toEqual([])
    expect(execFileSync('git', ['branch', '--list', 'principia/*'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('')
    h.daemon.up = true
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'go', worktree: 'new', name: 'retry-me' })
    expect(a.state).toBe('busy')
    const live = (await h.ok('worktree.list', { projectId: p.id })).items.filter((w: any) => !w.removedAt)
    expect(live.length).toBe(1)
  })
})

describe('hook command quoting', () => {
  it('leaves a plain binary name alone and quotes a path with spaces (the Mac app)', async () => {
    const { shellWord } = await import('../src/agents.ts')
    expect(shellWord('principia')).toBe('principia')
    expect(shellWord('/usr/local/bin/principia')).toBe('/usr/local/bin/principia')
    expect(shellWord('/Users/me/Library/Application Support/Principia 2/server/bin/principia')).toBe("'/Users/me/Library/Application Support/Principia 2/server/bin/principia'")
    expect(shellWord("it's")).toBe("'it'\\''s'")
  })
})

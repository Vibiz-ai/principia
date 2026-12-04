/** CLI-FIRST.md §13.1 acceptance 1: the registry covers every channel once, with approvals and limits where due. */
import { describe, expect, it } from 'vitest'
import { INVOKE_CHANNELS } from '../ipc'
import { COMMANDS, UI_ONLY, byChannel, byPath, channelOf, closestPaths, isUiOnly, matchArgv, NOUNS, pathKey } from './registry'
import { refusal } from './access'
import { parseArgv, ArgvError } from './argv'
import { exitCodeOf, FOUNDER_CLI, FOUNDER_UI, type Caller } from './types'

describe('the command registry', () => {
  it('maps every IPC channel to a command or lists it as UI only with a reason', () => {
    const targets = new Set(COMMANDS.map(channelOf).filter(Boolean))
    const missing = INVOKE_CHANNELS.filter((c) => !targets.has(c) && !isUiOnly(c))
    expect(missing).toEqual([])
    expect(INVOKE_CHANNELS.length).toBeGreaterThan(390)
    for (const [ch, why] of Object.entries(UI_ONLY)) {
      expect(why.trim().length, ch).toBeGreaterThan(3)
      expect(targets.has(ch as never), `${ch} is both a command and UI only`).toBe(false)
      expect((INVOKE_CHANNELS as readonly string[]).includes(ch), `${ch} is not a channel`).toBe(true)
    }
  })

  it('has no duplicate paths, and every path starts with a known noun', () => {
    const keys = COMMANDS.map((c) => pathKey(c.path))
    expect(keys.length).toBe(new Set(keys).size)
    for (const c of COMMANDS) expect(NOUNS as readonly string[], pathKey(c.path)).toContain(c.path[0])
  })

  it('gives every irreversible command an approval kind and every list a limit', () => {
    for (const c of COMMANDS) {
      if (c.risk === 'irreversible') expect(c.approval, pathKey(c.path)).toBeTruthy()
      else expect(c.approval, pathKey(c.path)).toBeUndefined()
      if (c.list) {
        expect(c.list.defaultLimit).toBeLessThanOrEqual(c.list.maxLimit)
        expect(c.list.maxLimit).toBeLessThanOrEqual(500)
      }
      if (c.risk === 'read') expect(c.startsAgent, pathKey(c.path)).toBeFalsy()
    }
  })

  it('keeps secret values and window-only channels out of the CLI', () => {
    for (const ch of ['secrets:reveal', 'secrets:copy', 'secrets:parseEnv', 'sessions:attach', 'ui:confirm', 'clipboard:writeText']) {
      expect(isUiOnly(ch), ch).toBe(true)
      expect(byChannel(ch)).toBeNull()
    }
    // keys list returns names only, and the founder alone sets one
    expect(byPath('keys set')!.audience).toBe('human')
    expect(byPath('chat answer')!.audience).toBe('human')
    expect(byPath('chat mode')!.audience).toBe('human')
  })

  it('finds commands by path, channel and argv, and suggests close ones', () => {
    expect(byPath(['task', 'create'])!.target).toEqual({ channel: 'tasks:create' })
    expect(byChannel('tasks:create')!.path).toEqual(['task', 'create'])
    expect(matchArgv(['task', 'plan', 'show', 'plan_1'])).toMatchObject({ spec: { path: ['task', 'plan', 'show'] }, rest: ['plan_1'] })
    expect(matchArgv(['nope'])).toBeNull()
    expect(closestPaths('task creat')[0]).toBe('task create')
  })
})

describe('who may run what (coarse, §4)', () => {
  const agent: Caller = { kind: 'agent', companyId: 'co_a', sessionId: 's_1', agentId: null, runId: null, stepId: null, personId: 'founder' }
  const general: Caller = { kind: 'general', sessionId: 's_g', personId: 'founder' }
  const slack: Caller = { kind: 'slack', companyId: 'co_a', runId: 'r_1', sessionId: null, triggerId: null, personId: 'founder' }
  const task: Caller = { kind: 'task', companyId: 'co_a', taskId: 'task_1', runId: 'r_1', stepId: 'st_1', personId: 'founder' }
  const s = (p: string) => byPath(p)!

  it('lets the founder run everything except window-only commands from the CLI', () => {
    for (const c of COMMANDS) expect(refusal(c, FOUNDER_UI)).toBeNull()
    expect(refusal(s('keys set'), FOUNDER_CLI)).toBeNull()
  })
  it('refuses human commands to agents', () => {
    expect(refusal(s('keys set'), agent)).toMatch(/founder only/)
    expect(refusal(s('ask answer'), agent)).toMatch(/founder only/)
    expect(refusal(s('task create'), agent)).toBeNull()
    expect(refusal(s('workflow remove'), agent)).toMatch(/founder only/)
  })
  it('keeps General away from keys, memory and connections', () => {
    expect(refusal(s('keys list'), general)).toMatch(/General/)
    expect(refusal(s('memory facts'), general)).toMatch(/General/)
    expect(refusal(s('connection list'), general)).toMatch(/General/)
    expect(refusal(s('search memory'), general)).toMatch(/General/)
    expect(refusal(s('chat start'), general)).toBeNull()
    expect(refusal(s('business list'), general)).toBeNull()
    expect(refusal(s('forum post'), general)).toMatch(/inside the business/)
  })
  it('restricts Slack runs to reads and their few writes', () => {
    expect(refusal(s('task create'), slack)).toBeNull()
    expect(refusal(s('forum read'), slack)).toBeNull()
    expect(refusal(s('forum post'), slack)).toMatch(/Slack/)
    expect(refusal(s('browser state'), slack)).toMatch(/browser/)
    expect(refusal(s('chat start'), slack)).toMatch(/Slack/)
  })
  it('lets a task run write only task commands (the tree is checked with ids)', () => {
    expect(refusal(s('task update'), task)).toBeNull()
    expect(refusal(s('forum post'), task)).toMatch(/task/)
    expect(refusal(s('memory facts'), task)).toBeNull()
  })
})

describe('argv', () => {
  it('turns words, positionals and flags into an envelope', () => {
    const p = parseArgv(['agent', 'ask', 'agt_1', 'Fix', 'the', 'footer', '--json', '--request-id', 'req_12345678', '--limit', '5'])
    expect(p.spec.path).toEqual(['agent', 'ask'])
    expect(p.json).toBe(true)
    expect(p.envelope).toMatchObject({ v: 1, command: ['agent', 'ask'], requestId: 'req_12345678', limit: 5, args: { agentId: 'agt_1', text: 'Fix the footer' } })
    expect(() => parseArgv(['task', 'list', 'loose'])).toThrow(/no positional/)
    // CLI-FIRST.md §11: `task create <title>` is the short form; spec.expand makes the full request
    const short = parseArgv(['task', 'create', 'Fix', 'it', '--brief', 'why', '--task-json-not-a-flag'])
    expect(short.envelope.args).toMatchObject({ title: 'Fix it', brief: 'why' })
    expect(byPath('task create')!.expand!({ title: 'Fix it', brief: 'why', companyId: 'co_a' })).toMatchObject({ task: { title: 'Fix it', description: 'why', companyId: 'co_a', source: 'manual', status: 'todo' } })
    // a JSON flag value is the object it spells
    expect(parseArgv(['task', 'create', '--task', '{"title":"x"}']).envelope.args).toEqual({ task: { title: 'x' } })
    expect(parseArgv(['task', 'create', '--args', '{"task":{"title":"x"}}']).envelope.args).toEqual({ task: { title: 'x' } })
    const r = parseArgv(['task', 'list', '--business', 'co_a', '--args', '{"status":["todo"]}', '--no-archived'])
    expect(r.envelope.args).toEqual({ companyId: 'co_a', status: ['todo'], archived: false })
    expect(parseArgv(['workflow', 'remove', 'wf_1', '--retry-request', 'abcdefgh1', '--yes']).envelope).toMatchObject({ requestId: 'abcdefgh1', yes: true, args: { id: 'wf_1' } })
  })
  it('says what was meant on an unknown command', () => {
    expect(() => parseArgv(['tsak', 'list'])).toThrow(ArgvError)
  })
  it('maps results to the CLI exit codes', () => {
    const meta = { command: 'x', requestId: null, caller: 'c', schema: '1.0' }
    expect(exitCodeOf({ ok: true, result: 1, meta })).toBe(0)
    expect(exitCodeOf({ ok: true, status: 'waiting_for_you', approval: { id: 'ap', kind: 'delete', summary: '', expiresAt: '', askId: null }, meta })).toBe(3)
    expect(exitCodeOf({ ok: false, error: { code: 'version_mismatch', message: '' }, meta })).toBe(4)
    expect(exitCodeOf({ ok: false, error: { code: 'forbidden', message: '' }, meta })).toBe(5)
    expect(exitCodeOf({ ok: false, error: { code: 'approval_denied', message: '' }, meta })).toBe(8)
  })
})

describe('argv: text flags stay text', () => {
  it('--code 0370 is the code, not the number 370', async () => {
    const { parseArgv } = await import('./argv')
    expect(parseArgv(['app', 'cli-devices', 'approve', 'pair_1', '--code', '0370']).envelope.args).toMatchObject({ id: 'pair_1', code: '0370' })
  })
})

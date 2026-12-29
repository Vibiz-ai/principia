import { describe, expect, it } from 'vitest'
import { COMMANDS, getCommand, newId } from '@principia/protocol'
import { GLOBAL_FLAGS, UsageError, matchCommand, parseCommandArgs, parseLeading } from '../src/argv.ts'
import { commandHelp } from '../src/context.ts'
import { fieldsOf } from '../src/schema.ts'

function parse(argv: string[]) {
  const lead = parseLeading(argv)
  const m = matchCommand(lead.words)
  if (!m) throw new Error('no command')
  const args = parseCommandArgs(m.command, lead.words.slice(m.used), lead.rest, lead.globals)
  return { cmd: m.command.name, args, globals: lead.globals }
}

describe('generated from the registry', () => {
  it('every command is reachable by its words and has help', () => {
    for (const c of COMMANDS) {
      const m = matchCommand(c.name.split('.'))
      expect(m?.command.name).toBe(c.name)
      expect(m?.used).toBe(c.name.split('.').length)
      expect(commandHelp(c)).toContain(c.summary)
    }
    expect(COMMANDS.length).toBe(91)
  })

  it('no command field can shadow a global flag', () => {
    const globals = new Set(Object.keys(GLOBAL_FLAGS))
    for (const c of COMMANDS) for (const f of fieldsOf(c.args)) expect(globals.has(f.flag), `${c.name} --${f.flag}`).toBe(false)
  })

  it('maps field kinds', () => {
    const byKey = (name: string) => Object.fromEntries(fieldsOf(getCommand(name)!.args).map((f) => [f.key, f]))
    const launch = byKey('agent.launch')
    expect(launch.projectId).toMatchObject({ kind: 'string', required: true, flag: 'project-id' })
    expect(launch.cli).toMatchObject({ kind: 'string', choices: ['claude', 'codex'], required: false, defaultValue: 'claude' })
    expect(launch.worktree).toMatchObject({ kind: 'string', required: false })
    expect(launch.limits!.kind).toBe('json')
    expect(byKey('agent.list').states).toMatchObject({ kind: 'list', itemKind: 'string' })
    expect(byKey('worktree.remove').force).toMatchObject({ kind: 'boolean' })
    expect(byKey('routine.create').trigger!.kind).toBe('json')
    expect(byKey('routine.update').model).toMatchObject({ kind: 'string', nullable: true })
    expect(fieldsOf(getCommand('status')!.args)).toEqual([])
  })
})

describe('argv parsing', () => {
  const agt = newId('agent')
  const prj = newId('project')

  it('spells multi-word commands and takes positionals for required fields', () => {
    expect(parse(['project', 'env', 'set', prj, 'API_KEY', 'v=1'])).toMatchObject({
      cmd: 'project.env.set',
      args: { projectId: prj, key: 'API_KEY', value: 'v=1' },
    })
    expect(parse(['agent', 'send', agt, 'hello there'])).toMatchObject({ cmd: 'agent.send', args: { agentId: agt, text: 'hello there' } })
    expect(parse(['agent', 'send', '--text', 'hi', agt]).args).toEqual({ agentId: agt, text: 'hi' })
  })

  it('parses kebab flags, numbers, negatives, booleans, lists, json and null', () => {
    expect(parse(['agent', 'subagents', agt, '--limit', '5'])).toMatchObject({ cmd: 'agent.subagents', args: { agentId: agt, limit: 5 } })
    expect(parse(['agent', 'read', agt, '--after', '-1', '--limit=20']).args).toEqual({ agentId: agt, after: -1, limit: 20 })
    expect(parse(['worktree', 'remove', '--worktree-id', 'wt_x', '--force']).args).toEqual({ worktreeId: 'wt_x', force: true })
    expect(parse(['project', 'list', '--no-include-archived']).args).toEqual({ includeArchived: false })
    expect(parse(['project', 'list', '--include-archived=false']).args).toEqual({ includeArchived: false })
    expect(parse(['agent', 'list', '--states', 'idle,busy', '--states', 'done']).args).toEqual({ states: ['idle', 'busy', 'done'] })
    expect(parse(['agent', 'launch', prj, 'do it', '--limits', '{"wallTimeMin":30}']).args).toEqual({
      projectId: prj,
      prompt: 'do it',
      limits: { wallTimeMin: 30 },
    })
    expect(parse(['routine', 'update', 'rtn_x', '--model', 'null']).args).toEqual({ routineId: 'rtn_x', model: null })
    expect(parse(['agent', 'get', '--agentId', agt]).args).toEqual({ agentId: agt })
  })

  it('reads global flags anywhere', () => {
    const p = parse(['--json', '--url', 'http://x', 'agent', 'get', agt, '--wait', '5', '--idempotency-key', 'abcdefgh'])
    expect(p.globals).toMatchObject({ json: true, url: 'http://x', wait: 5, idempotencyKey: 'abcdefgh' })
    expect(p.args).toEqual({ agentId: agt })
  })

  it('rejects unknown flags, extra positionals and bad numbers', () => {
    expect(() => parse(['agent', 'get', '--nope', 'x'])).toThrow(UsageError)
    expect(() => parse(['agent', 'get', agt, 'extra'])).toThrow(/unexpected argument "extra"/)
    expect(() => parse(['agent', 'list', '--limit', 'ten'])).toThrow(/expects a number/)
    expect(() => parse(['agent', 'launch', prj, 'x', '--limits', '{bad'])).toThrow(/expects JSON/)
  })
})

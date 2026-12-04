/**
 * CLI-FIRST.md §1 rule 4, §10, §13.2 acceptance 7: the `hive` server's tool families (task_*, company_*, slack_*,
 * hive_workflow_*) are registry commands. A call of an old tool name goes through dispatch as its owner (scope, audit)
 * and runs the broker's one implementation; the same command from the CLI does the same.
 */
import { describe, expect, it, vi } from 'vitest'
import { HIVE_TOOL_COMMANDS, HIVE_TOOL_SPECS, hiveToolOf } from '../../../shared/commands/hiveTools'
import { AUTHOR_TOOLS } from '../../../shared/authoring'
import { SLACK_TOOLS } from '../../../shared/slack'
import { COMPANY_TOOLS, SESSION_TASK_TOOLS, TASK_TOOLS } from '../../company/taskToolDefs'
import { byPath, pathKey } from '../../../shared/commands/registry'
import { refusal } from '../../../shared/commands/access'
import { callHiveTool } from '../mcpAliases'
import { AGENT_A, AGENT_B, CO_A, GENERAL, makeFixture, nativeOk, SLACK_A, TASK_A } from './fixture'
import type { CliHost } from '../composite/cli'
import { loadTools, mcpHandlers } from '../../../cli/mcp'

const d = nativeOk ? describe : describe.skip
const as = (caller: Parameters<typeof refusal>[1]) => ({ kind: 'caller' as const, caller })

describe('every hive tool family is in the registry', () => {
  it('each task_*, company_*, slack_* and hive_workflow_* tool has its command, and back', () => {
    for (const tool of [...TASK_TOOLS, ...SESSION_TASK_TOOLS, ...COMPANY_TOOLS, ...SLACK_TOOLS, ...AUTHOR_TOOLS]) {
      const c = HIVE_TOOL_COMMANDS[tool]
      expect(c, tool).toBeTruthy()
      const spec = byPath(c!.path)
      expect(spec, tool).toBeTruthy()
      expect(hiveToolOf(spec!.path)).toBe(tool)
    }
    expect(HIVE_TOOL_SPECS.length).toBe(Object.keys(HIVE_TOOL_COMMANDS).length)
  })

  it('agents, task runs and General may call them; Slack runs only the reads and the Slack writes', () => {
    for (const s of HIVE_TOOL_SPECS) {
      expect(refusal(s, AGENT_A), pathKey(s.path)).toBeNull()
      expect(refusal(s, TASK_A), pathKey(s.path)).toBeNull()
      expect(refusal(s, GENERAL), pathKey(s.path)).toBeNull()
    }
    expect(refusal(byPath('slack post')!, SLACK_A)).toBeNull()
    expect(refusal(byPath('task report')!, SLACK_A)).not.toBeNull()
  })
})

d('a hive tool call goes through dispatch and runs the broker\'s implementation', () => {
  const host = (fn: NonNullable<CliHost['hiveTool']>): Omit<CliHost, 'appVersion'> => ({ hiveTool: fn })

  it('task_report from a session: dispatch as that session, the tool runs for it, audited', async () => {
    const hiveTool = vi.fn(async () => ({ ok: true, reported: 'done' }))
    const f = makeFixture({ cli: host(hiveTool) })
    const out = await callHiveTool(f.layer, f.db, { sessionId: 's_taska' }, 'task_report', { outcome: 'done', summary: 'Shipped' }, { task_id: 'task_parent' })
    expect(out).toEqual({ ok: true, reported: 'done' })
    expect(hiveTool).toHaveBeenCalledTimes(1)
    const [owner, tool, args, hints] = hiveTool.mock.calls[0] as unknown as [unknown, string, Record<string, unknown>, Record<string, unknown>]
    expect(owner).toEqual({ sessionId: 's_taska' })
    expect(tool).toBe('task_report')
    expect(args).toEqual({ outcome: 'done', summary: 'Shipped' })
    expect(hints).toEqual({ task_id: 'task_parent' })
    const audit = f.audit.list({}).find((e) => e.command === 'task report')
    expect(audit).toMatchObject({ outcome: 'ok' })
  })

  it('the tool\'s own refusal comes back as its message', async () => {
    const f = makeFixture({ cli: host(async () => { throw new Error('You are not working on a task') }) })
    await expect(callHiveTool(f.layer, f.db, { sessionId: 's_agenta' }, 'task_report', { outcome: 'done', summary: 'x' }, {})).rejects.toThrow('You are not working on a task')
  })

  it('scope still holds: an agent naming another business\'s routine is not found, and the tool never runs', async () => {
    const hiveTool = vi.fn(async () => ({}))
    const f = makeFixture({ cli: host(hiveTool) })
    await expect(callHiveTool(f.layer, f.db, { sessionId: 's_agentb' }, 'hive_workflow_get', { id: 'wf_acme' }, {})).rejects.toThrow(/not found/i)
    expect(hiveTool).not.toHaveBeenCalled()
    await callHiveTool(f.layer, f.db, { sessionId: 's_agenta' }, 'hive_workflow_get', { id: 'wf_acme' }, {})
    expect(hiveTool).toHaveBeenCalledTimes(1)
  })

  it('the CLI command runs the same tool as its caller\'s session (`principia task note "…"`)', async () => {
    const hiveTool = vi.fn(async () => ({ commented: true }))
    const f = makeFixture({ cli: host(hiveTool) })
    const r = await f.layer.call({ v: 1, command: ['task', 'note'], args: { text: 'On it' } }, as(AGENT_A))
    expect(r).toMatchObject({ ok: true, result: { commented: true } })
    expect(hiveTool.mock.calls[0]!.slice(0, 3)).toEqual([{ sessionId: 's_agenta' }, 'task_comment', { text: 'On it' }])
    // an agent's --business of another business is not found before anything runs
    const other = await f.layer.call({ v: 1, command: ['task', 'note'], args: { text: 'x', companyId: 'Beta' } }, as(AGENT_A))
    expect(other).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(hiveTool).toHaveBeenCalledTimes(1)
    void AGENT_B
    void CO_A
  })

  it('the founder\'s own terminal is no session: the command says to run it inside one', async () => {
    const f = makeFixture({ cli: host(async () => ({})) })
    const r = await f.layer.call({ v: 1, command: ['task', 'report'], args: {} }, { kind: 'founder-cli' })
    expect(r).toMatchObject({ ok: false, error: { code: 'bad_request' } })
  })

  it('principia mcp lists the old names (task_comment, hive_workflow_get, …) with their own schemas, and runs them', async () => {
    const hiveTool = vi.fn(async () => ({ commented: true }))
    const schema = (ch: string): Record<string, unknown> | null => (ch === 'tool:task_comment' ? { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['text'] } : ch.startsWith('tool:') ? { type: 'object', properties: {} } : null)
    const f = makeFixture({ cli: host(hiveTool), requestSchema: schema })
    const call = (env: Parameters<typeof f.layer.call>[0]) => f.layer.call(env, as(AGENT_A))
    const loaded = await loadTools(call, null)
    const names = loaded.tools.map((t) => t.name)
    for (const n of ['task_comment', 'task_create', 'task_report', 'hive_workflow_get', 'hive_workflow_create', 'company_file_task', 'principia_task_note']) expect(names, n).toContain(n)
    const old = loaded.tools.find((t) => t.name === 'task_comment')!
    expect(old.inputSchema).toMatchObject({ properties: { text: { type: 'string' }, request_id: { type: 'string' } }, required: ['text'] })
    const r = await mcpHandlers(call, null, loaded).callTool('task_comment', { text: 'Done', request_id: 'req_12345678' })
    expect(r.isError).toBeFalsy()
    expect(hiveTool.mock.calls[0]!.slice(0, 3)).toEqual([{ sessionId: 's_agenta' }, 'task_comment', { text: 'Done' }])
    // attached next to the hive server, the old names stay that server's
    const bare = await loadTools(call, null, { aliases: false })
    expect(bare.tools.map((t) => t.name)).not.toContain('task_comment')
    expect(bare.tools.map((t) => t.name)).toContain('principia_task_note')
  })
})

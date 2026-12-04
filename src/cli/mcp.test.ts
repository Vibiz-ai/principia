/**
 * CLI-FIRST.md §13.2 acceptance 7: `principia mcp` lists one tool per command the caller may run (generated from the
 * registry) plus the old names as aliases, and every call goes through dispatch (one copy of the logic).
 */
import { describe, expect, it, vi } from 'vitest'
import type { CallEnvelope } from '../shared/commands/types'
import { mcpToolName } from '../shared/commands/mcp'
import { AGENT_A, GENERAL, makeFixture, nativeOk } from '../main/commands/__tests__/fixture'
import { callTool, loadTools, mcpHandlers } from './mcp'

const d = nativeOk ? describe : describe.skip
const overview = { note: 'Headlines only.', companies: [{ id: 'co_acme', name: 'Acme' }] }

function setup(caller = GENERAL) {
  const f = makeFixture({
    cli: { hq: { overview: () => overview, call: vi.fn() } },
    requestSchema: (ch) => (ch === 'tasks:list' ? { type: 'object', properties: { companyId: { type: 'string' } }, additionalProperties: false } : { type: 'object', properties: {} })
  })
  const spy = vi.spyOn(f.layer, 'call')
  const call = (env: CallEnvelope) => f.layer.call(env, { kind: 'caller', caller })
  return { f, spy, call }
}

d('principia mcp (generated from the registry)', () => {
  it('lists a tool per command this caller may run, with schemas, and the old hq_* names for General', async () => {
    const { call } = setup()
    const t = await loadTools(call, null)
    const names = t.tools.map((x) => x.name)
    expect(names).toEqual(expect.arrayContaining(['principia_task_list', 'principia_business_headlines', 'principia_chat_result', 'principia_wait', 'hq_overview', 'hq_start_chat', 'hq_chat_result', 'hq_create_company']))
    expect(names).not.toContain('principia_watch') // a stream is not a tool
    expect(names).not.toContain('principia_keys_set')
    const list = t.tools.find((x) => x.name === 'principia_task_list')!
    expect(list.inputSchema).toMatchObject({ properties: { companyId: { type: 'string' }, limit: { type: 'integer' }, cursor: { type: 'string' } } })
    expect(list.annotations).toEqual({ readOnlyHint: true })
    expect(new Set(names).size).toBe(names.length)
  })

  it('an agent gets no General tools', async () => {
    const { call } = setup(AGENT_A)
    const names = (await loadTools(call, null)).tools.map((x) => x.name)
    expect(names).toContain('principia_task_create')
    expect(names).not.toContain('hq_start_chat')
    expect(names).not.toContain('principia_business_ask')
  })

  it('hq_overview over MCP equals `business headlines`, and both went through dispatch', async () => {
    const { call, spy } = setup()
    const loaded = await loadTools(call, null)
    spy.mockClear()
    const h = mcpHandlers(call, null, loaded)
    const viaAlias = await h.callTool('hq_overview', {})
    const viaTool = await h.callTool(mcpToolName(['business', 'headlines']), {})
    expect(JSON.parse(viaAlias.content[0]!.text)).toEqual(overview)
    expect(JSON.parse(viaTool.content[0]!.text)).toEqual({ result: overview })
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls.map((c) => (c[0] as CallEnvelope).command)).toEqual([['business', 'headlines'], ['business', 'headlines']])
  })

  it('starting with a real session token does not trip the per-second limit (agent-context a noun at a time)', async () => {
    const f = makeFixture({ cli: { hq: { overview: () => overview, call: vi.fn() } } })
    const { token } = f.tokens.mintWithCaller(AGENT_A, { ownerId: 's_agenta' })
    f.handlers.set('tasks:list', () => [])
    const call = (env: CallEnvelope) => f.layer.call(env, { kind: 'socket', token: env.token ?? null, peerPid: null })
    const loaded = await loadTools(call, token)
    expect(loaded.tools.length).toBeGreaterThan(40)
    const r = await mcpHandlers(call, token, loaded).callTool('principia_task_list', { limit: 2 })
    expect(r.isError).toBeUndefined()
  })

  it('limit, cursor and request_id ride on the envelope, not in the args', async () => {
    const sent: CallEnvelope[] = []
    const r = await callTool(async (e) => (sent.push(e), { ok: true, result: [], meta: { command: 'task comment', requestId: 'req_mcp_123', caller: 'x', schema: '1.1' } }), 'pct_t', { path: ['task', 'comment'] }, { id: 'task_1', text: 'hi', request_id: 'req_mcp_123', limit: 3 })
    expect(r.isError).toBeUndefined()
    expect(sent[0]).toMatchObject({ command: ['task', 'comment'], token: 'pct_t', requestId: 'req_mcp_123', limit: 3, args: { id: 'task_1', text: 'hi' } })
    const denied = await callTool(async () => ({ ok: false, error: { code: 'forbidden', message: 'no' }, meta: { command: '', requestId: null, caller: '', schema: '1.1' } }), null, { path: ['task', 'list'] }, {})
    expect(denied).toMatchObject({ isError: true })
  })
})

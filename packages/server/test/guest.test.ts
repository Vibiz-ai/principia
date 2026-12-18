/**
 * Guest links (/guest/s/<id>#<token>): the share token is a caller that sees one agent only, and only its name,
 * state and conversation (secrets masked); Watch is read-only, Work here may also send it messages.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { MemoryRelay } from '../src/people/test-harness.ts'
import { wirePeople } from '../src/people-wiring.ts'
import { type Harness, harness, project } from './helpers.ts'

let h: Harness | null = null
afterEach(async () => {
  await h?.close()
  h = null
})

async function setup() {
  const relay = new MemoryRelay()
  h = await harness({
    people: wirePeople({
      sandbox: { cliFile: 'claude', cliArgs: [], modelEnvKeys: [] },
      shareBase: 'https://box.test/guest',
      mailbox: (id) => relay.mailboxFor(id),
      relayFetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":true}' }),
    }),
  })
  const p = await project(h)
  await h.ok('project.env.set', { projectId: p.id, key: 'STRIPE_KEY', value: 'sk_live_guest_secret_987' })
  const shared = await h.ok('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main', name: 'shared' })
  const p2 = await project(h, 'Other')
  const other = await h.ok('agent.launch', { projectId: p2.id, prompt: 'y', worktree: 'main', name: 'other' })
  const link = async (mode: 'watch' | 'work') => {
    const share = await h!.ok('share.create', { agentId: shared.id, mode })
    const m = /\/guest\/s\/(shr_[0-9A-Z]+)#([A-Za-z0-9_-]+)$/.exec(share.url)
    expect(m).toBeTruthy()
    return { id: m![1]!, token: m![2]! }
  }
  return { p, shared, other, link }
}

describe('guest links', () => {
  it('share.self tells the guest its agent and mode; the agent is trimmed to name, state and conversation', async () => {
    const { shared, link } = await setup()
    const g = await link('watch')
    const guest = h!.srv.resolveBearer(g.token)
    expect(guest.kind).toBe('guest')
    const self = await h!.ok('share.self', {}, { caller: guest })
    expect(self).toMatchObject({ shareId: g.id, mode: 'watch', agent: { id: shared.id, name: 'shared' } })
    for (const a of [self.agent, await h!.ok('agent.get', { agentId: shared.id }, { caller: guest })]) {
      expect(a).toMatchObject({ worktreeId: null, parentId: null, model: null, sessionId: null, procId: null, costUsdToday: 0, origin: { kind: 'owner', deviceId: null } })
    }
    // the owner still sees everything
    expect((await h!.ok('agent.get', { agentId: shared.id })).procId).not.toBeNull()
    expect(((await h!.call('share.self', {})) as any).error.code).toBe('bad_request')
  })

  it('nothing else is visible: other agents, lists, projects, status, the inbox', async () => {
    const { p, other, link } = await setup()
    const guest = h!.srv.resolveBearer((await link('work')).token)
    for (const [cmd, args] of [
      ['agent.get', { agentId: other.id }],
      ['agent.read', { agentId: other.id }],
      ['agent.send', { agentId: other.id, text: 'hi' }],
      ['agent.list', {}],
      ['project.get', { projectId: p.id }],
      ['status', {}],
      ['inbox.list', {}],
      ['share.list', {}],
      ['agent.stop', { agentId: other.id }],
    ] as const) {
      const r = (await h!.call(cmd, args, { caller: guest })) as any
      expect([cmd, r.status, r.error?.code]).toEqual([cmd, 'error', 'forbidden'])
    }
  })

  it('Watch is read-only; Work here may send to its agent; the transcript reaches it with secrets masked', async () => {
    const { shared, link } = await setup()
    const watch = h!.srv.resolveBearer((await link('watch')).token)
    const work = h!.srv.resolveBearer((await link('work')).token)
    expect(((await h!.call('agent.send', { agentId: shared.id, text: 'hello' }, { caller: watch })) as any).error.code).toBe('forbidden')
    const sent = await h!.ok('agent.send', { agentId: shared.id, text: 'hello from a guest' }, { caller: work })
    expect(sent.agent.sessionId).toBeNull()
    h!.srv.core.db.run(`INSERT INTO transcript(agent_id, seq, at, role, text, tool_name) VALUES (:a, 0, :at, 'assistant', :t, NULL)`, {
      a: shared.id,
      at: new Date().toISOString(),
      t: 'the key is sk_live_guest_secret_987, done',
    })
    const read = await h!.ok('agent.read', { agentId: shared.id }, { caller: watch })
    expect(read.items).toHaveLength(1)
    expect(read.items[0].text).not.toContain('sk_live_guest_secret_987')
    expect((await h!.ok('agent.read', { agentId: shared.id })).items[0].text).toContain('sk_live_guest_secret_987')
  })

  it('a revoked link stops working, and its stream sees only its agent, trimmed', async () => {
    const { shared, other, link } = await setup()
    const g = await link('watch')
    const { port } = await h!.srv.listen()
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream`)
    const got: any[] = []
    ws.on('message', (m) => got.push(JSON.parse(String(m))))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ t: 'hello', protocol: '2.0', token: g.token }))
    ws.send(JSON.stringify({ t: 'sub', topics: ['*'], since: 0 }))
    await new Promise((r) => setTimeout(r, 100))
    const events = got.filter((m) => m.t === 'event').map((m) => m.event.body)
    expect(events.length).toBeGreaterThan(0)
    for (const b of events) {
      expect(b.type.startsWith('agent.')).toBe(true)
      expect(b.agent?.id ?? b.agentId).toBe(shared.id)
      if (b.agent) expect(b.agent.procId).toBeNull()
    }
    expect(JSON.stringify(events)).not.toContain(other.id)

    await h!.ok('share.revoke', { shareId: g.id })
    await new Promise((r) => setTimeout(r, 50))
    expect(got.some((m) => m.t === 'error' && m.error.code === 'revoked')).toBe(true)
    expect(() => h!.srv.resolveBearer(g.token)).toThrow(/revoked/)
    ws.close()
  })
})

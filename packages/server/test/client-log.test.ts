import { afterEach, describe, expect, it } from 'vitest'
import { agentCaller, type Harness, harness, project } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

describe('what people saw in the apps', () => {
  it('is kept for the owner, without secrets, and read back by time and kind', async () => {
    h = await harness()
    const p = await project(h)
    await h.ok('project.env.set', { projectId: p.id, key: 'K', value: 'supersecretvalue' })
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'go', worktree: 'main' })
    await h.ok('client.report', {
      app: 'ios',
      events: [
        { at: '2026-12-01T10:00:00.000Z', kind: 'error', what: 'agent.send', detail: 'old' },
        { at: '2027-01-02T10:00:00.000Z', kind: 'timing', what: 'first reply', ms: 4200 },
        { at: '2027-01-02T10:00:01.000Z', kind: 'crash', what: 'boom', detail: 'at supersecretvalue' },
      ],
    })
    const since = '2027-01-01T00:00:00.000Z'
    expect((await h.ok('client.log', { since })).items.map((e: { what: string }) => e.what)).toEqual(['first reply', 'boom'])
    const [crash, ...none] = (await h.ok('client.log', { since, problems: true })).items
    expect(none).toEqual([])
    expect(crash).toMatchObject({ app: 'ios', kind: 'crash' })
    expect(crash.detail).not.toContain('supersecretvalue')
    expect(await h.call('client.log', {}, { caller: agentCaller(h, a.id) })).toMatchObject({ status: 'error', error: { code: 'forbidden' } })
  })
})

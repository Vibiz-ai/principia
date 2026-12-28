/** Pinned chats, messages for later and the Library. */
import { afterEach, describe, expect, it } from 'vitest'
import { extractLinks, titleOf } from '../src/library.ts'
import { FakeClock, flush, type Harness, harness, hook, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

async function launch(h: Harness, p?: any, over: Record<string, unknown> = {}) {
  const proj = p ?? (await project(h))
  const a = await h.ok('agent.launch', { projectId: proj.id, prompt: 'fix the bug', worktree: 'main', ...over })
  return { p: proj, a }
}
const state = (h: Harness, id: string) => h.srv.services.agents.get(id)
const written = (h: Harness, procId: string) => h.daemon.procs.get(procId)?.written ?? []
const iso = (ms: number) => new Date(ms).toISOString()

describe('agent.pin', () => {
  it('pins and unpins, keeps the first pin time, publishes the change and filters agent.list', async () => {
    h = await harness()
    const { p, a } = await launch(h)
    await h.ok('agent.stop', { agentId: a.id })
    const { a: b } = await launch(h, p)
    expect(a.pinnedAt).toBeNull()
    const seen: string[] = []
    h.srv.core.bus.subscribe((e) => e.body.type === 'agent.updated' && seen.push(String(e.body.agent.pinnedAt)))
    const pinned = await h.ok('agent.pin', { agentId: a.id, pinned: true })
    expect(pinned.pinnedAt).toBe('2026-12-18T08:00:00.000Z')
    h.clock.advance(60_000)
    expect((await h.ok('agent.pin', { agentId: a.id, pinned: true })).pinnedAt).toBe('2026-12-18T08:00:00.000Z')
    expect(seen).toEqual(['2026-12-18T08:00:00.000Z'])
    expect((await h.ok('agent.list', { pinned: true })).items.map((x: any) => x.id)).toEqual([a.id])
    expect((await h.ok('agent.list', { pinned: false })).items.map((x: any) => x.id)).toEqual([b.id])
    expect((await h.ok('agent.list', {})).items).toHaveLength(2)
    expect((await h.ok('agent.pin', { agentId: a.id, pinned: false })).pinnedAt).toBeNull()
    expect((await h.ok('agent.list', { pinned: true })).items).toHaveLength(0)
  })

  it('is for the owner only', async () => {
    h = await harness()
    const { a } = await launch(h)
    const r = (await h.call('agent.pin', { agentId: a.id, pinned: true }, { caller: { kind: 'agent', agent: state(h, a.id) } })) as any
    expect(r.status).toBe('error')
    expect(r.error.code).toBe('forbidden')
  })
})

describe('agent.clear', () => {
  const idle = { hook_event_name: 'Notification', message: 'Claude is waiting for your input', notification_type: 'idle_prompt' }
  const asks = async (h: Harness) => (await h.ok('inbox.list', {})).items.filter((i: any) => i.kind === 'needs_input')

  it('takes a chat and its ask off the lists without stopping it, and Undo asks again', async () => {
    h = await harness()
    const { a } = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    await hook(h, a.id, idle)
    expect(await asks(h)).toHaveLength(1)
    const c = await h.ok('agent.clear', { agentId: a.id })
    expect(c).toMatchObject({ state: 'needs_input', clearedAt: '2026-12-18T08:00:00.000Z' })
    expect(c.procId).not.toBeNull()
    expect(await asks(h)).toHaveLength(0)
    expect((await h.ok('agent.clear', { agentId: a.id, cleared: false })).clearedAt).toBeNull()
    expect(await asks(h)).toHaveLength(1)
  })

  it('stays off when it only idles, and comes back when it works or asks something', async () => {
    h = await harness()
    const { a } = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    await h.ok('agent.clear', { agentId: a.id })
    await hook(h, a.id, idle)
    expect(state(h, a.id)).toMatchObject({ state: 'needs_input', clearedAt: '2026-12-18T08:00:00.000Z' })
    expect(await asks(h)).toHaveLength(0)
    await hook(h, a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go on' })
    expect(state(h, a.id)).toMatchObject({ state: 'busy', clearedAt: null })
    await hook(h, a.id, { hook_event_name: 'Stop' })
    await h.ok('agent.clear', { agentId: a.id })
    await hook(h, a.id, { ...idle, message: 'Which database?' })
    expect(state(h, a.id).clearedAt).toBeNull()
    expect(await asks(h)).toHaveLength(1)
  })

  it('stays off when it is stopped, and is for the owner only', async () => {
    h = await harness()
    const { a } = await launch(h)
    const r = (await h.call('agent.clear', { agentId: a.id }, { caller: { kind: 'agent', agent: state(h, a.id) } })) as any
    expect(r.error.code).toBe('forbidden')
    await hook(h, a.id, { hook_event_name: 'Stop' })
    await h.ok('agent.clear', { agentId: a.id })
    await h.ok('agent.stop', { agentId: a.id })
    expect(state(h, a.id)).toMatchObject({ state: 'done', clearedAt: '2026-12-18T08:00:00.000Z' })
  })
})

describe('agent.later', () => {
  it('delivers at its time like agent.send (typed in when idle), once', async () => {
    h = await harness()
    const { a } = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Stop' }) // idle
    const at = iso(h.clock.now() + 3_600_000)
    const l = await h.ok('agent.later', { agentId: a.id, at, text: 'check the deploy' })
    expect(l).toMatchObject({ status: 'pending', at, agentId: a.id, delivery: null })
    expect((await h.ok('agent.later.list', { agentId: a.id })).items.map((x: any) => x.id)).toEqual([l.id])

    h.clock.advance(3_599_000)
    await h.srv.tick(h.clock.now())
    expect(written(h, `${a.id}-g1`)).toHaveLength(0)
    h.clock.advance(2_000)
    await h.srv.tick(h.clock.now())
    expect(written(h, `${a.id}-g1`)[0]).toContain('check the deploy')
    await h.srv.tick(h.clock.now())
    expect(written(h, `${a.id}-g1`).filter((w) => w.includes('check the deploy'))).toHaveLength(1)
    const done = (await h.ok('agent.later.list', { agentId: a.id, pendingOnly: false })).items[0]
    expect(done).toMatchObject({ status: 'sent', delivery: 'delivered', doneAt: '2026-12-18T09:00:01.000Z' })
    expect((await h.ok('agent.later.list', { agentId: a.id })).items).toHaveLength(0)
  })

  it('queues for a busy agent and resumes an ended one, as agent.send does', async () => {
    h = await harness()
    const { p, a } = await launch(h)
    await h.ok('agent.later', { agentId: a.id, at: iso(h.clock.now() + 60_000), text: 'and the docs' })
    h.clock.advance(61_000)
    await h.srv.tick(h.clock.now())
    expect((await h.ok('agent.later.list', { pendingOnly: false })).items[0]).toMatchObject({ status: 'sent', delivery: 'queued' })
    await h.ok('agent.stop', { agentId: a.id })
    await flush()
    await h.ok('agent.later', { agentId: a.id, at: iso(h.clock.now() + 60_000), text: 'one more thing' })
    h.clock.advance(61_000)
    await h.srv.tick(h.clock.now())
    const resumed = h.daemon.spawns.find((s) => s.procId === `${a.id}-g2`)!
    expect(resumed.args).toContain('--resume')
    expect(resumed.args.at(-1)).toBe('one more thing')
    expect(state(h, a.id).state).toBe('busy')
    void p
  })

  it('survives a restart: a message due while principiad was down goes out once on start', async () => {
    h = await harness()
    const { a } = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    const l = await h.ok('agent.later', { agentId: a.id, at: iso(h.clock.now() + 3_600_000), text: 'good morning' })
    await h.srv.close()
    h.clock.advance(2 * 3_600_000)
    await h.restart()
    expect(written(h, `${a.id}-g1`).filter((w) => w.includes('good morning'))).toHaveLength(1)
    await h.srv.tick(h.clock.now())
    await h.restart()
    expect(written(h, `${a.id}-g1`).filter((w) => w.includes('good morning'))).toHaveLength(1)
    expect((await h.ok('agent.later.list', { pendingOnly: false })).items[0]).toMatchObject({ id: l.id, status: 'sent' })
  })

  it('a pending one survives a restart and fires at its time', async () => {
    h = await harness()
    const { a } = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    await h.ok('agent.later', { agentId: a.id, at: iso(h.clock.now() + 3_600_000), text: 'later on' })
    await h.restart()
    expect(written(h, `${a.id}-g1`)).toHaveLength(0)
    h.clock.advance(3_600_000)
    await h.srv.tick(h.clock.now())
    expect(written(h, `${a.id}-g1`)[0]).toContain('later on')
  })

  it('cancel: it never goes out; a sent one cannot be canceled', async () => {
    h = await harness()
    const { a } = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    const l = await h.ok('agent.later', { agentId: a.id, at: iso(h.clock.now() + 60_000), text: 'never' })
    const events: string[] = []
    h.srv.core.bus.subscribe((e) => e.body.type === 'later.updated' && events.push(e.body.later.status))
    expect((await h.ok('agent.later.cancel', { laterId: l.id })).status).toBe('canceled')
    expect((await h.ok('agent.later.cancel', { laterId: l.id })).status).toBe('canceled')
    expect(events).toEqual(['canceled'])
    h.clock.advance(120_000)
    await h.srv.tick(h.clock.now())
    expect(written(h, `${a.id}-g1`)).toHaveLength(0)

    const sent = await h.ok('agent.later', { agentId: a.id, at: iso(h.clock.now()), text: 'now' })
    await h.srv.tick(h.clock.now())
    const r = (await h.call('agent.later.cancel', { laterId: sent.id })) as any
    expect(r.error.code).toBe('conflict')
  })

  it('what cannot be delivered becomes an inbox item that says why', async () => {
    h = await harness()
    const { a } = await launch(h)
    await h.ok('agent.stop', { agentId: a.id })
    await flush()
    await h.ok('agent.later', { agentId: a.id, at: iso(h.clock.now() + 60_000), text: 'wake up' })
    await h.ok('queue.pause', {})
    h.clock.advance(61_000)
    await h.srv.tick(h.clock.now())
    const l = (await h.ok('agent.later.list', { pendingOnly: false })).items[0]
    expect(l).toMatchObject({ status: 'failed' })
    expect(l.error).toMatch(/paused/)
    const item = (await h.ok('inbox.list', {})).items.find((i: any) => i.kind === 'info' && i.agentId === a.id)
    expect(item.title).toMatch(/was not sent/)
    expect(item.body).toMatch(/paused/)
    expect(item.body).toContain('wake up')
  })

  it('waits a while for a session daemon that is not up, then gives up and tells the owner', async () => {
    h = await harness()
    const { a } = await launch(h)
    await h.ok('agent.stop', { agentId: a.id })
    await flush()
    await h.ok('agent.later', { agentId: a.id, at: iso(h.clock.now() + 60_000), text: 'hello' })
    h.daemon.up = false
    h.clock.advance(61_000)
    await h.srv.tick(h.clock.now())
    expect((await h.ok('agent.later.list', {})).items[0].status).toBe('pending')
    h.clock.advance(11 * 60_000)
    await h.srv.tick(h.clock.now())
    expect((await h.ok('agent.later.list', { pendingOnly: false })).items[0].status).toBe('failed')
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'info' && /not sent/.test(i.title))).toBe(true)
    h.daemon.up = true
  })

  it('refuses a time long past', async () => {
    h = await harness()
    const { a } = await launch(h)
    const r = (await h.call('agent.later', { agentId: a.id, at: iso(h.clock.now() - 3_600_000), text: 'x' })) as any
    expect(r.error.code).toBe('invalid_args')
  })
})

describe('library.list', () => {
  it('finds links: markdown titles, PRs and issues, trailing punctuation, dedupe', () => {
    const links = extractLinks([
      'Opened https://github.com/acme/app/pull/42. See [the docs](https://docs.acme.dev/guide) and https://github.com/acme/app/issues/7).',
      'Again https://github.com/acme/app/pull/42/ and (https://example.com/a_(b)) and http://x.io',
    ])
    expect(links).toEqual([
      { url: 'https://github.com/acme/app/pull/42', title: 'PR #42 · acme/app' },
      { url: 'https://docs.acme.dev/guide', title: 'the docs' },
      { url: 'https://github.com/acme/app/issues/7', title: 'Issue #7 · acme/app' },
      { url: 'https://example.com/a_(b)', title: 'example.com/a_(b)' },
      { url: 'http://x.io', title: 'x.io' },
    ])
    expect(titleOf('https://www.vercel.com/')).toBe('vercel.com')
  })

  it('lists finished agents newest first with their report and links; filters by project; pages', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T08:00:00.000Z') })
    const p1 = await project(h, 'One')
    const p2 = await project(h, 'Two')
    const made: string[] = []
    for (let i = 0; i < 5; i++) {
      const { a } = await launch(h, i % 2 ? p2 : p1)
      h.srv.core.db.run(`INSERT INTO transcript(agent_id, seq, at, role, text) VALUES (:id, 100, :at, 'assistant', :t)`, {
        id: a.id,
        at: iso(h.clock.now()),
        t: i === 0 ? 'Done: https://github.com/acme/app/pull/1 and https://github.com/acme/app/pull/1' : `step ${i}`,
      })
      await h.ok('agent.report', { agentId: a.id, status: 'done', summary: `Report ${i}${i === 3 ? ' see https://acme.dev/x' : ''}` })
      await hook(h, a.id, { hook_event_name: 'Stop' })
      await flush()
      made.push(a.id)
      h.clock.advance(60_000)
    }
    // a running agent is not in the Library
    await launch(h, await project(h, 'Three'))

    const all = await h.ok('library.list', {})
    const reports = all.items.filter((i: any) => i.kind === 'report')
    expect(reports.map((i: any) => i.agentId)).toEqual([...made].reverse())
    expect(reports[0]).toMatchObject({ text: 'Report 4', state: 'done', branch: null, agentName: expect.any(String) })
    const links = all.items.filter((i: any) => i.kind === 'link')
    expect(links.map((l: any) => [l.agentId, l.url, l.title])).toEqual([
      [made[3], 'https://acme.dev/x', 'acme.dev/x'],
      [made[0], 'https://github.com/acme/app/pull/1', 'PR #1 · acme/app'],
    ])
    expect(all.next).toBeNull()

    const two = await h.ok('library.list', { projectId: p2.id })
    expect(two.items.filter((i: any) => i.kind === 'report').map((i: any) => i.agentId)).toEqual([made[3], made[1]])

    const first = await h.ok('library.list', { limit: 2 })
    expect(first.items.filter((i: any) => i.kind === 'report').map((i: any) => i.agentId)).toEqual([made[4], made[3]])
    expect(first.next).toEqual(expect.any(String))
    const second = await h.ok('library.list', { limit: 2, before: first.next })
    expect(second.items.filter((i: any) => i.kind === 'report').map((i: any) => i.agentId)).toEqual([made[2], made[1]])
    const third = await h.ok('library.list', { limit: 2, before: second.next })
    expect(third.items.filter((i: any) => i.kind === 'report').map((i: any) => i.agentId)).toEqual([made[0]])
    expect(third.next).toBeNull()
  })

  it('stays fast with a thousand finished agents (index on ended_at)', async () => {
    h = await harness()
    const p = await project(h)
    const { a } = await launch(h, p)
    const db = h.srv.core.db
    const row = db.get<Record<string, unknown>>('SELECT * FROM agents WHERE id = :id', { id: a.id })!
    const cols = Object.keys(row)
    db.tx(() => {
      for (let i = 0; i < 1000; i++) {
        const id = `agt_${String(i).padStart(26, '0')}`
        const vals = { ...row, id, token_hash: `t${i}`, state: 'done', report: `r ${i} https://x.dev/${i}`, ended_at: iso(Date.parse('2026-01-01T00:00:00Z') + i * 60_000) }
        db.run(`INSERT INTO agents(${cols.join(',')}) VALUES (${cols.map((c) => `:${c}`).join(',')})`, vals)
      }
    })
    const plan = db.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT a.id FROM agents a LEFT JOIN worktrees w ON w.id = a.worktree_id WHERE a.ended_at IS NOT NULL AND +a.state IN ('done','failed') ORDER BY a.ended_at DESC, a.id DESC LIMIT 51`,
    )
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/agents_ended/)
    const t0 = performance.now()
    let before: string | undefined
    let n = 0
    for (let i = 0; i < 20; i++) {
      const r = await h.ok('library.list', { limit: 50, ...(before ? { before } : {}) })
      n += r.items.filter((x: any) => x.kind === 'report').length
      if (!r.next) break
      before = r.next
    }
    expect(n).toBe(1000)
    expect(performance.now() - t0).toBeLessThan(2000)
  })
})

describe('routines remember a permission mode', () => {
  it('stores it and its runs launch with it', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const p = await project(h)
    const r = await h.ok('routine.create', {
      projectId: p.id,
      name: 'repeat',
      prompt: 'do it again',
      trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'UTC' },
      worktree: false,
      permissionMode: 'acceptEdits',
    })
    expect(r.permissionMode).toBe('acceptEdits')
    await h.ok('routine.run', { routineId: r.id })
    await flush()
    const spec = h.daemon.last()
    expect(spec.args.slice(spec.args.indexOf('--permission-mode'), spec.args.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'acceptEdits'])
    expect((await h.ok('routine.update', { routineId: r.id, permissionMode: null })).permissionMode).toBeNull()
  })
})

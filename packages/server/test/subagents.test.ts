import { appendFileSync, mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Subagent } from '@principia/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flush, type Harness, harness, hook, project, transcriptFile } from './helpers.ts'

let h: Harness
afterEach(async () => {
  vi.useRealTimers()
  await h?.close()
})

const at = (h: Harness, s = 0): string => new Date(h.clock.now() + s * 1000).toISOString()
const jsonl = (lines: unknown[]): string => lines.map((l) => JSON.stringify(l) + '\n').join('')

async function launch(h: Harness, over: Record<string, unknown> = {}): Promise<any> {
  const p = await project(h)
  return h.ok('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main', ...over })
}

/** a Claude agent whose session file is known, and the folder of its subagents */
async function claude(over: Record<string, unknown> = {}): Promise<{ id: string; dir: string; poke: () => Promise<unknown> }> {
  const a = await launch(h, over)
  const t = transcriptFile(h, a.id)
  writeFileSync(t, '')
  const dir = join(t.replace(/\.jsonl$/, ''), 'subagents')
  mkdirSync(dir, { recursive: true })
  const poke = () => hook(h, a.id, { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: {}, transcript_path: t })
  await poke()
  return { id: a.id, dir, poke }
}

const user = (s = 0, content: unknown = 'go') => ({ type: 'user', timestamp: at(h, s), message: { role: 'user', content } })
const said = (id: string, s: number, block: unknown, usage: [number, number, number, number], stop: string | null = 'tool_use') => ({
  type: 'assistant',
  timestamp: at(h, s),
  message: {
    id,
    model: 'claude-opus-5-6',
    stop_reason: stop,
    content: [block],
    usage: { input_tokens: usage[0], cache_creation_input_tokens: usage[1], cache_read_input_tokens: usage[2], output_tokens: usage[3] },
  },
})
const bash = (command: string) => ({ type: 'tool_use', id: `t${command}`, name: 'Bash', input: { command } })
const text = { type: 'text', text: 'ok' }

function put(dir: string, id: string, lines: unknown[], meta: Record<string, unknown> | null = {}): string {
  const path = join(dir, `agent-${id}.jsonl`)
  writeFileSync(path, jsonl(lines))
  if (meta) setMeta(dir, id, meta)
  return path
}
const setMeta = (dir: string, id: string, meta: Record<string, unknown>) =>
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: `task ${id}`, model: 'opus', spawnDepth: 1, ...meta }))

const list = async (id: string, limit = 50): Promise<any> => {
  const r = await h.ok('agent.subagents', { agentId: id, limit })
  for (const s of r.items) Subagent.parse(s)
  return r
}
const running = async (id: string): Promise<number> => (await h.ok('agent.get', { agentId: id })).subagentsRunning
const published = (id: string): number[] => {
  const out: number[] = []
  h.srv.core.bus.subscribe((e) => {
    if (e.body.type === 'agent.updated' && e.body.agent.id === id) out.push(e.body.agent.subagentsRunning)
  })
  return out
}

describe('Claude Code', () => {
  it('lists running, finished and stopped ones; a message written as several lines counts once', async () => {
    h = await harness()
    const { id, dir, poke } = await claude()
    put(dir, 'old', [user(-7200), said('m1', -7100, bash('ls'), [1, 0, 0, 1])])
    utimesSync(join(dir, 'agent-old.jsonl'), new Date(h.clock.now() - 7100_000), new Date(h.clock.now() - 7100_000))
    put(dir, 'fin', [user(1), said('m1', 5, text, [10, 0, 0, 5], 'end_turn')], { finished: true, agentType: 'Explore' })
    put(dir, 'run', [
      user(2),
      said('a', 3, text, [3, 100, 1000, 1], null),
      said('a', 4, bash('pnpm test\n  --run'), [3, 100, 1000, 40]),
      user(5, [{ type: 'tool_result', content: 'fine' }]),
      said('b', 6, { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/work/src/agents.ts' } }, [2, 0, 1100, 20]),
      said('b', 6, bash('pnpm typecheck'), [2, 0, 1100, 20]),
    ])
    put(dir, 'deep', [user(3)], { spawnDepth: 2 })
    await poke()

    const r = await list(id)
    expect(r.items.map((s: any) => [s.id, s.status, s.depth])).toEqual([['deep', 'running', 2], ['run', 'running', 1], ['fin', 'done', 1], ['old', 'stopped', 1]])
    expect(r.items[1]).toEqual({
      id: 'run',
      name: 'task run',
      kind: 'general-purpose',
      model: 'claude-opus-5-6',
      status: 'running',
      startedAt: at(h, 2),
      lastActivityAt: at(h, 6),
      endedAt: null,
      tokens: 1143 + 1122,
      outputTokens: 60,
      toolUses: 3,
      now: 'Bash pnpm typecheck',
      depth: 1,
    })
    expect(r.items[2]).toMatchObject({ kind: 'Explore', endedAt: at(h, 5), tokens: 15 })
    expect(r).toMatchObject({ running: 2, total: 4, tokens: 2265 + 15 + 2 })
    // the sums are of all of them, whatever the limit
    expect(await list(id, 1)).toMatchObject({ items: [{ id: 'deep' }], running: 2, total: 4, tokens: 2282 })
    expect((await h.ok('agent.list', {})).items[0].subagentsRunning).toBe(2)
  })

  it('says so when the number changes: start, end, resume, and the end of the agent', async () => {
    h = await harness()
    const { id, dir, poke } = await claude()
    const seen = published(id)
    const f = put(dir, 'a', [user(1)])
    await poke()
    await poke()
    expect(seen).toEqual([1])
    appendFileSync(f, jsonl([said('m', 2, text, [1, 0, 0, 1], 'end_turn')]))
    setMeta(dir, 'a', { finished: true })
    await hook(h, id, { hook_event_name: 'SubagentStop' })
    expect(seen).toEqual([1, 0])
    // sent another message: Claude Code takes `finished` away until it ends again
    appendFileSync(f, jsonl([user(9)]))
    setMeta(dir, 'a', {})
    await poke()
    expect(seen).toEqual([1, 0, 1])
    h.daemon.exit(h.srv.services.agents.procOf(id)!, { code: 1 })
    await flush()
    expect(seen.at(-1)).toBe(0)
    expect(await running(id)).toBe(0)
    expect((await list(id)).items[0]).toMatchObject({ status: 'stopped', endedAt: at(h, 9) })
  })

  it('notices an end no hook tells of', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    h = await harness()
    const { id, dir, poke } = await claude()
    put(dir, 'a', [user(1)])
    await poke()
    const seen = published(id)
    setMeta(dir, 'a', { finished: true })
    vi.advanceTimersByTime(3000)
    expect(seen).toEqual([0])
  })

  it('a restarted agent does not take the ones of its last process for running; a restarted server counts again', async () => {
    h = await harness()
    const { id, dir, poke } = await claude()
    put(dir, 'a', [user(1)])
    await poke()
    await h.restart()
    expect(await running(id)).toBe(1)
    h.daemon.exit(h.srv.services.agents.procOf(id)!, { code: 1 })
    await flush()
    h.clock.advance(60_000)
    await h.ok('agent.resume', { agentId: id })
    await poke()
    expect(await list(id)).toMatchObject({ running: 0, items: [{ status: 'stopped' }] })
    expect(await running(id)).toBe(0)
  })

  it('half-written and corrupt lines, a corrupt or missing meta file, a huge line', async () => {
    h = await harness()
    const { id, dir } = await claude()
    const whole = JSON.stringify(said('m2', 3, text, [100, 0, 0, 0]))
    const f = put(dir, 'a', [user(1), said('m1', 2, text, [1, 0, 0, 0])])
    appendFileSync(f, '{not json}\n' + whole.slice(0, 40))
    writeFileSync(join(dir, 'agent-a.meta.json'), '{"descr')
    put(dir, 'b', [user(1), said('m', 2, text, [7, 0, 0, 0], 'end_turn')], null)
    expect((await list(id)).items.map((s: any) => [s.id, s.tokens, s.status])).toEqual([['a', 1, 'running'], ['b', 7, 'done']])
    appendFileSync(f, whole.slice(40) + '\n')
    appendFileSync(f, `{"type":"user","pad":"${'x'.repeat(9 * 1024 * 1024)}"}\n` + jsonl([said('m3', 4, text, [1000, 0, 0, 0])]))
    setMeta(dir, 'a', { description: 'now whole' })
    // went on without a meta file: not over after all
    appendFileSync(join(dir, 'agent-b.jsonl'), jsonl([user(5)]))
    expect((await list(id)).items.map((s: any) => [s.name, s.tokens, s.status])).toEqual([['now whole', 1101, 'running'], ['subagent', 7, 'running']])
  })

  it("a workflow's are over when its journal says so; a fork does not count its parent's conversation", async () => {
    h = await harness()
    const { id, dir } = await claude()
    const run = join(dir, 'workflows', 'wf_1')
    mkdirSync(run, { recursive: true })
    put(run, 'w1', [user(1), said('m', 2, bash('ls'), [1, 0, 0, 0])])
    put(run, 'w2', [user(1)])
    writeFileSync(join(run, 'journal.jsonl'), jsonl([{ type: 'launched' }, { type: 'started', agentId: 'w1' }, { type: 'started', agentId: 'w2' }, { type: 'result', agentId: 'w1' }]))
    // forks are told by their file's birth: real time here
    const now = (s: number) => new Date(Date.now() + s * 1000).toISOString()
    put(dir, 'fork', [{ ...said('p', 0, bash('old'), [5000, 0, 0, 0]), timestamp: now(-600) }, { ...said('q', 0, bash('own'), [3, 0, 0, 0]), timestamp: now(1) }], { isFork: true })
    const by = Object.fromEntries((await list(id)).items.map((s: any) => [s.id, s]))
    expect(by.w1.status).toBe('done')
    expect(by.w2.status).toBe('running')
    expect(by.fork).toMatchObject({ tokens: 3, toolUses: 1, now: 'Bash own' })
  })

  it('masks secrets and keeps to the maximum lengths', async () => {
    h = await harness()
    const { id, dir } = await claude()
    const p = (await h.ok('project.list', {})).items[0]
    await h.ok('project.env.set', { projectId: p.id, key: 'K', value: 'hunter2secret' })
    put(dir, 'a', [user(1), said('m', 2, bash(`curl -H hunter2secret ${'y'.repeat(5000)}`), [1, 0, 0, 0])], { description: `use hunter2secret ${'z'.repeat(5000)}`, agentType: 'k'.repeat(500) })
    const s = (await list(id)).items[0]
    expect(JSON.stringify(s)).not.toContain('hunter2')
    expect(s.now).toMatch(/^Bash curl -H \[redacted\] y+…$/)
    expect([s.name.length, s.kind.length, s.now.length]).toEqual([300, 100, 300])
  })

  it('reads nothing outside the projects folder', async () => {
    h = await harness()
    const { id, dir, poke } = await claude()
    const outside = join(h.dir, 'outside')
    mkdirSync(outside)
    const f = put(outside, 'x', [user(1)])
    // a file, then the whole folder, as symlinks
    symlinkSync(f, join(dir, 'agent-x.jsonl'))
    symlinkSync(outside, join(dir, 'more'))
    await poke()
    expect((await list(id)).total).toBe(0)
    renameSync(dir, `${dir}-was`)
    symlinkSync(outside, dir)
    expect((await list(id)).total).toBe(0)
    // a session file recorded outside of it
    mkdirSync(join(outside, 's', 'subagents'), { recursive: true })
    put(join(outside, 's', 'subagents'), 'y', [user(1)])
    h.srv.core.db.run('UPDATE agents SET transcript_path = :t WHERE id = :id', { id, t: join(outside, 's.jsonl') })
    expect((await list(id)).total).toBe(0)
  })

  it('never reads for a sandboxed agent', async () => {
    h = await harness()
    const { id, dir } = await claude()
    put(dir, 'a', [user(1)])
    expect((await list(id)).total).toBe(1)
    h.srv.core.db.run('UPDATE agents SET sandboxed = 1 WHERE id = :id', { id })
    await h.restart()
    expect((await list(id)).total).toBe(0)
  })
})

describe('Codex', () => {
  const ev = (s: number, type: string, payload: Record<string, unknown>, ordinal = 100) => ({ timestamp: at(h, s), ordinal, type, payload })
  const spawned = (parent: string, depth: number, path: string) => ({
    parent_thread_id: parent,
    agent_path: path,
    agent_nickname: 'Ada',
    subagent_history_start_ordinal: 10,
    source: { subagent: { thread_spawn: { parent_thread_id: parent, depth, agent_path: path } } },
  })
  function thread(id: string, s: number, meta: Record<string, unknown>, lines: unknown[] = []): string {
    const path = join(h.config.codexHome, 'sessions', ...at(h).slice(0, 10).split('-'), `rollout-${id}.jsonl`)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, jsonl([ev(s, 'session_meta', { id, timestamp: at(h, s), source: 'cli', ...meta }, 0), ...lines]))
    return path
  }
  const total = (n: number, out: number) => ({ type: 'token_count', info: { total_token_usage: { input_tokens: n - out, cached_input_tokens: 5, output_tokens: out, total_tokens: n } } })

  it('finds the threads its own thread spawned, and theirs', async () => {
    h = await harness()
    const a = await launch(h, { cli: 'codex' })
    const cwd = h.daemon.last().cwd
    thread('root', 1, { cwd })
    thread('other', 1, { cwd: '/elsewhere' })
    thread('notmine', 2, { cwd, ...spawned('other', 1, '/root/not_mine') })
    const f = thread('kid', 2, { cwd, ...spawned('root', 1, '/root/fix_tests') }, [
      // the parent's conversation, copied
      ev(2, 'event_msg', { type: 'task_started', turn_id: 'parent' }, 5),
      ev(2, 'response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"old"}' }, 6),
      ev(3, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      ev(3, 'turn_context', { model: 'gpt-x' }),
      ev(4, 'event_msg', total(100, 10)),
      ev(5, 'response_item', { type: 'custom_tool_call', name: 'exec', input: 'const r = await tools.exec_command({cmd: "pnpm \\"test\\"", x: 1})' }),
      ev(6, 'response_item', { type: 'function_call', name: 'wait', arguments: '{}' }),
      ev(7, 'event_msg', total(250, 30)),
    ])
    thread('grandkid', 8, { cwd, ...spawned('kid', 2, '/root/fix_tests/look') }, [ev(8, 'event_msg', { type: 'task_started', turn_id: 'g' }), ev(9, 'event_msg', { type: 'turn_aborted', turn_id: 'g' })])

    const r = await list(a.id)
    expect(r.items.map((s: any) => [s.id, s.status, s.depth])).toEqual([['kid', 'running', 1], ['grandkid', 'stopped', 2]])
    expect(r.items[0]).toMatchObject({ name: 'fix tests', kind: null, model: 'gpt-x', tokens: 250, outputTokens: 30, toolUses: 2, now: 'exec pnpm "test"', startedAt: at(h, 2), lastActivityAt: at(h, 7) })
    expect(await running(a.id)).toBe(1)

    const { agents } = h.srv.services
    const notify = () => agents.hook({ agentId: a.id, source: 'codex', payload: { type: 'agent-turn-complete', 'thread-id': 'root' } } as any, agents.get(a.id))
    appendFileSync(f, jsonl([ev(9, 'event_msg', { type: 'task_complete', turn_id: 't1' })]))
    await notify()
    expect(await running(a.id)).toBe(0)
    expect((await list(a.id)).items.find((s: any) => s.id === 'kid')).toMatchObject({ status: 'done', endedAt: at(h, 9) })
    // given more to do
    appendFileSync(f, jsonl([ev(20, 'event_msg', { type: 'task_started', turn_id: 't2' })]))
    await notify()
    expect(await running(a.id)).toBe(1)
  })
})

describe('the stuck check', () => {
  it('spares an agent whose subagent is at work, not one whose subagent went quiet too', async () => {
    h = await harness()
    const { id, dir } = await claude({ limits: { stuckAfterMin: 10, wallTimeMin: 600 } })
    const f = put(dir, 'a', [user(1)])
    for (let i = 0; i < 3; i++) {
      h.clock.advance(9 * 60_000)
      appendFileSync(f, jsonl([said(`m${i}`, 0, bash('make'), [1, 0, 0, 1])]))
      await h.srv.tick(h.clock.now())
    }
    expect((await h.ok('agent.get', { agentId: id })).state).toBe('busy')
    const stuck = async () => (await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'stuck')
    expect(await stuck()).toBe(false)
    h.clock.advance(11 * 60_000)
    await h.srv.tick(h.clock.now())
    expect(await stuck()).toBe(true)
    h.clock.advance(10 * 60_000)
    await h.srv.tick(h.clock.now())
    expect(await h.ok('agent.get', { agentId: id })).toMatchObject({ state: 'failed', stateReason: 'stuck' })
  })
})

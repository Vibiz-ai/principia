import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { COMMANDS, newId } from '@principia/protocol'
import { run } from '../src/run.ts'
import { fieldsOf } from '../src/schema.ts'
import { captureIo, meta, startFake, type Fake } from './fake-server.ts'

let fake: Fake
beforeAll(async () => {
  fake = await startFake()
})
afterAll(async () => {
  await fake.close()
})
beforeEach(() => {
  fake.seen.length = 0
  fake.handle = (r) => ({ body: { status: 'ok', result: { ok: true }, meta: meta(r.body?.cmd ?? '') } })
})

const agt = newId('agent')

describe('transport', () => {
  it('uses the unix socket with no token (the owner on the server)', async () => {
    const { io, out } = captureIo({ PRINCIPIA_RUN_DIR: fake.socketPath.replace(/\/principiad-v2\.sock$/, '') })
    const code = await run(['status', '--json'], { ...io, exists: (p) => p === fake.socketPath })
    expect(code).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual({ ok: true })
    expect(fake.seen).toHaveLength(1)
    const s = fake.seen[0]!
    expect(s.path).toBe('/v1/cmd')
    expect(s.headers.authorization).toBeUndefined()
    expect(s.headers['x-principia-protocol']).toBe('2.0')
    expect(s.body).toEqual({ cmd: 'status', args: {}, wait: 0 })
  })

  it('uses PRINCIPIA_URL + PRINCIPIA_TOKEN over HTTP (agents) before any socket', async () => {
    const { io } = captureIo({ PRINCIPIA_URL: fake.url, PRINCIPIA_TOKEN: 'agent-token-123' })
    expect(await run(['agent', 'get', agt], { ...io, exists: () => true })).toBe(0)
    expect(fake.seen[0]!.headers.authorization).toBe('Bearer agent-token-123')
    expect(fake.seen[0]!.body).toEqual({ cmd: 'agent.get', args: { agentId: agt }, wait: 0 })
  })

  it('--url and --auth-token flags win over env', async () => {
    const { io } = captureIo({ PRINCIPIA_URL: 'http://127.0.0.1:1', PRINCIPIA_TOKEN: 'env' })
    expect(await run(['--url', fake.url, '--auth-token', 'device-tok', 'queue', 'status'], io)).toBe(0)
    expect(fake.seen[0]!.headers.authorization).toBe('Bearer device-tok')
  })

  it('reports an unreachable server as exit 4 after retries', async () => {
    const { io, out } = captureIo({ PRINCIPIA_URL: 'http://127.0.0.1:1' })
    expect(await run(['status', '--json'], io)).toBe(4)
    expect(JSON.parse(out.stdout).error.code).toBe('unavailable')
  })

  it('with nothing configured, says how to connect', async () => {
    const { io, out } = captureIo({ HOME: '/nonexistent-home', XDG_CONFIG_HOME: '/nonexistent-cfg' })
    expect(await run(['status'], io)).toBe(4)
    expect(out.stderr).toMatch(/no principiad to talk to/)
    expect(out.stderr).toMatch(/principia serve/)
  })
})

describe('commands', () => {
  const env = () => ({ PRINCIPIA_URL: fake.url })

  it('sends a fresh idempotency key for mutating commands, none for reads, and honours --idempotency-key', async () => {
    const { io } = captureIo(env())
    await run(['agent', 'send', agt, 'hi'], io)
    await run(['agent', 'send', agt, 'hi'], io)
    await run(['agent', 'get', agt], io)
    await run(['agent', 'send', agt, 'hi', '--idempotency-key', 'my-key-123'], io)
    const keys = fake.seen.map((s) => s.body.idempotencyKey)
    expect(keys[0]).toMatch(/^cli-[0-9a-f-]{36}$/)
    expect(keys[1]).toMatch(/^cli-/)
    expect(keys[0]).not.toBe(keys[1])
    expect(keys[2]).toBeUndefined()
    expect(keys[3]).toBe('my-key-123')
  })

  it('every command without required args goes through to the server under its registry name', async () => {
    const free = COMMANDS.filter((c) => fieldsOf(c.args).every((f) => !f.required))
    expect(free.length).toBeGreaterThan(20)
    for (const c of free) {
      const { io } = captureIo(env())
      expect(await run([...c.name.split('.'), '--json'], io), c.name).toBe(0)
    }
    expect(fake.seen.map((s) => s.body.cmd)).toEqual(free.map((c) => c.name))
  })

  it('merges --args JSON (also from stdin) under the flags', async () => {
    const prj = newId('project')
    const { io } = captureIo(env(), JSON.stringify({ projectId: prj, prompt: 'from stdin', cli: 'codex' }))
    expect(await run(['agent', 'launch', '--args', '-', '--name', 'w1'], io)).toBe(0)
    expect(fake.seen[0]!.body.args).toEqual({ projectId: prj, prompt: 'from stdin', cli: 'codex', name: 'w1' })
  })

  it('validates args before sending and names the flag', async () => {
    const { io, out } = captureIo(env())
    expect(await run(['agent', 'get', 'not-an-id', '--json'], io)).toBe(2)
    expect(fake.seen).toHaveLength(0)
    const err = JSON.parse(out.stdout).error
    expect(err.code).toBe('invalid_args')
    expect(err.message).toMatch(/--agent-id/)
  })

  it('prints human output: tables for lists, blocks for objects', async () => {
    fake.handle = (r) => ({
      body: {
        status: 'ok',
        meta: meta(r.body.cmd),
        result: { items: [{ id: 'prj_1', name: 'alpha', envKeys: ['A'] }, { id: 'prj_2', name: 'beta', envKeys: [] }] },
      },
    })
    const { io, out } = captureIo(env())
    expect(await run(['project', 'list'], io)).toBe(0)
    expect(out.stdout.split('\n')[0]).toMatch(/^id\s+name$/)
    expect(out.stdout).toMatch(/prj_2\s+beta/)
  })

  it('maps server errors to exit codes and stderr', async () => {
    fake.handle = (r) => ({
      status: 403,
      body: { status: 'error', meta: meta(r.body.cmd), error: { code: 'forbidden', message: 'not your project', hint: 'ask the owner' } },
    })
    const { io, out } = captureIo(env())
    expect(await run(['agent', 'stop', agt], io)).toBe(5)
    expect(out.stderr).toBe('error [forbidden]: not your project\nhint: ask the owner\n')
  })

  it('pending approval: exit 3, the approval and the key to retry with', async () => {
    const approval = {
      id: newId('approval'),
      kind: 'command',
      risky: false,
      status: 'pending',
      agentId: agt,
      contactId: null,
      cmd: 'peer.send',
      args: null,
      title: 'agent wants peer.send',
      detail: 'question?',
      idempotencyKey: null,
      requestedAt: '2026-12-18T09:00:00.000Z',
      expiresAt: '2026-12-19T09:00:00.000Z',
      decidedAt: null,
      decidedBy: null,
      note: null,
    }
    fake.handle = (r) => ({ body: { status: 'pending_approval', meta: meta(r.body.cmd), approval } })
    const { io, out } = captureIo(env())
    const code = await run(['peer', 'send', newId('contact'), 'helper', 'question?', '--wait', '30', '--json'], io)
    const printed = JSON.parse(out.stdout)
    expect(code).toBe(3)
    expect(printed.status).toBe('pending_approval')
    expect(printed.idempotencyKey).toBe(fake.seen[0]!.body.idempotencyKey)
    expect(fake.seen[0]!.body.wait).toBe(30)
  })

  it('retries in_progress with the same idempotency key', async () => {
    let n = 0
    fake.handle = (r) =>
      n++ === 0
        ? { status: 409, body: { status: 'error', meta: meta(r.body.cmd), error: { code: 'in_progress', message: 'still running' } } }
        : { body: { status: 'ok', meta: meta(r.body.cmd), result: { ok: true } } }
    const { io } = captureIo(env())
    expect(await run(['routine', 'run', newId('routine')], io)).toBe(0)
    expect(fake.seen).toHaveLength(2)
    expect(fake.seen[1]!.body.idempotencyKey).toBe(fake.seen[0]!.body.idempotencyKey)
  })

  it('an answer that is not an envelope is an internal error', async () => {
    fake.handle = () => ({ body: { hello: 'world' } })
    const { io, out } = captureIo(env())
    expect(await run(['status', '--json'], io)).toBe(1)
    expect(JSON.parse(out.stdout).error.code).toBe('internal')
  })

  it('unknown commands are usage errors; a group prints its commands', async () => {
    const a = captureIo(env())
    expect(await run(['agent', 'fly'], a.io)).toBe(2)
    expect(a.out.stderr).toMatch(/agent launch/)
    expect(a.out.stderr).toMatch(/unknown command "agent fly"/)
    const b = captureIo(env())
    expect(await run(['nonsense'], b.io)).toBe(2)
    expect(b.out.stderr).toMatch(/unknown command/)
    expect(fake.seen).toHaveLength(0)
  })
})

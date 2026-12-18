import { request } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { type Harness, harness, pairPhone, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

function overSocket(path: string, body: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: path, path: '/v1/cmd', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      let data = ''
      res.on('data', (d) => (data += d))
      res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(data) }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

function nextMsg(ws: WebSocket, pred: (m: any) => boolean, timeoutMs = 2000): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no matching message')), timeoutMs)
    const on = (raw: unknown) => {
      const m = JSON.parse(String(raw))
      if (pred(m)) {
        clearTimeout(t)
        ws.off('message', on)
        resolve(m)
      }
    }
    ws.on('message', on)
  })
}

describe('HTTP and WebSocket', () => {
  it('serves health, the unix socket as owner, device tokens over TCP, and hooks with agent tokens', async () => {
    h = await harness()
    const { port } = await h.srv.listen()
    const base = `http://127.0.0.1:${port}`
    expect(await (await fetch(`${base}/v1/health`)).json()).toEqual({ ok: true, protocol: '2.0' })

    // no token over TCP: an owner command is forbidden
    const anon = await fetch(`${base}/v1/cmd`, { method: 'POST', body: JSON.stringify({ cmd: 'queue.status' }) })
    expect(anon.status).toBe(403)
    const bad = await fetch(`${base}/v1/cmd`, { method: 'POST', headers: { authorization: 'Bearer nope' }, body: JSON.stringify({ cmd: 'queue.status' }) })
    expect(bad.status).toBe(401)
    expect(((await bad.json()) as any).error.code).toBe('unauthorized')
    const notJson = await fetch(`${base}/v1/cmd`, { method: 'POST', body: '{' })
    expect(notJson.status).toBe(400)

    // the 0600 socket is the owner
    const viaSocket = await overSocket(h.config.socketPath, { cmd: 'queue.status' })
    expect(viaSocket.json).toMatchObject({ status: 'ok', result: { paused: false } })

    const phone = await pairPhone(h)
    const auth = { authorization: `Bearer ${phone.token}`, 'x-principia-protocol': '2.0' }
    const st = await fetch(`${base}/v1/cmd`, { method: 'POST', headers: auth, body: JSON.stringify({ cmd: 'status' }) })
    const stj = (await st.json()) as any
    expect(stj).toMatchObject({ status: 'ok', meta: { cmd: 'status', protocol: '2.0', replayed: false } })
    expect(stj.result.daemon.ok).toBe(true)

    const p = await project(h)
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' })
    const agentToken = h.daemon.last().env.PRINCIPIA_TOKEN!
    const hk = await fetch(`${base}/v1/hook`, {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ agentId: a.id, source: 'claude', payload: { hook_event_name: 'Stop', session_id: a.sessionId } }),
    })
    expect(await hk.json()).toEqual({ ok: true })
    expect(h.srv.services.agents.get(a.id).state).toBe('idle')
    const wrong = await fetch(`${base}/v1/hook`, { method: 'POST', headers: { authorization: `Bearer ${phone.token}` }, body: '{}' })
    expect(wrong.status).toBe(401)
  })

  it('streams events with replay, and terminal bytes with one writer', async () => {
    h = await harness()
    const { port } = await h.srv.listen()
    const phone = await pairPhone(h)
    const p = await project(h)
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' })
    h.daemon.output(`${a.id}-g1`, 'hello from the pty\r\n')

    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream`, { headers: { authorization: `Bearer ${phone.token}` } })
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ t: 'hello', protocol: '2.0' }))
    const hello = await nextMsg(ws, (m) => m.t === 'hello')
    expect(hello.seq).toBeGreaterThan(0)
    // replay from the start: the agent.created event is there
    ws.send(JSON.stringify({ t: 'sub', topics: ['agent'], since: 0 }))
    const created = await nextMsg(ws, (m) => m.t === 'event' && m.event.body.type === 'agent.created')
    expect(created.event.body.agent.id).toBe(a.id)
    // live events
    const live = nextMsg(ws, (m) => m.t === 'event' && m.event.body.type === 'agent.updated' && m.event.body.agent.state === 'idle')
    await h.srv.services.agents.hook({ agentId: a.id, source: 'claude', payload: { hook_event_name: 'Stop', session_id: a.sessionId } as any }, h.srv.services.agents.get(a.id))
    await live

    ws.send(JSON.stringify({ t: 'term.attach', agentId: a.id, from: 0 }))
    const data = await nextMsg(ws, (m) => m.t === 'term.data')
    expect(data).toMatchObject({ start: 0, data: 'hello from the pty\r\n' })
    const more = nextMsg(ws, (m) => m.t === 'term.data' && m.start > 0)
    h.daemon.output(`${a.id}-g1`, 'more')
    expect((await more).data).toBe('more')

    ws.send(JSON.stringify({ t: 'term.input', agentId: a.id, data: 'ls\r' }))
    await new Promise((r) => setTimeout(r, 50))
    expect(h.daemon.procs.get(`${a.id}-g1`)!.written).toContain('ls\r')

    // another client takes over: the phone becomes a viewer
    await h.ok('terminal.take', { agentId: a.id })
    ws.send(JSON.stringify({ t: 'term.input', agentId: a.id, data: 'x' }))
    const err = await nextMsg(ws, (m) => m.t === 'error')
    expect(err.error.code).toBe('forbidden')

    const exit = nextMsg(ws, (m) => m.t === 'term.exit')
    h.daemon.exit(`${a.id}-g1`, { code: 0 })
    expect(await exit).toMatchObject({ agentId: a.id, code: 0 })
    ws.close()
  })

  it('a reconnect older than what is kept gets resync', async () => {
    h = await harness()
    const { port } = await h.srv.listen()
    const phone = await pairPhone(h)
    await h.ok('queue.pause', {})
    await h.ok('queue.resume', {})
    h.srv.core.db.run('DELETE FROM events WHERE seq < (SELECT MAX(seq) FROM events)')
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream`)
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ t: 'hello', protocol: '2.0', token: phone.token }))
    await nextMsg(ws, (m) => m.t === 'hello')
    ws.send(JSON.stringify({ t: 'sub', topics: ['*'], since: 0 }))
    expect((await nextMsg(ws, (m) => m.t === 'resync')).seq).toBeGreaterThan(0)
    ws.close()
  })
})

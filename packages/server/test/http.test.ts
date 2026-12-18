import { chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { type Harness, harness, pairPhone, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

function overSocket(path: string, body: unknown, token?: string | null): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
    const req = request({ socketPath: path, path: '/v1/cmd', method: 'POST', headers, agent: false }, (res) => {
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

    // the 0600 socket with the owner token is the owner
    const viaSocket = await overSocket(h.config.socketPath, { cmd: 'queue.status' }, h.srv.ownerToken())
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

  it('the unix socket: 0700 run dir, 0600 socket and owner token; owner scope needs the token; agents stay agents', async () => {
    h = await harness()
    const { port } = await h.srv.listen()
    const sock = h.config.socketPath
    const tokenFile = join(h.config.runDir, 'owner.token')
    expect(statSync(h.config.runDir).mode & 0o777).toBe(0o700)
    expect(statSync(sock).mode & 0o777).toBe(0o600)
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
    const owner = readFileSync(tokenFile, 'utf8').trim()
    expect(owner).toBe(h.srv.ownerToken())

    // no token on the socket is public: owner commands are refused
    const anon = await overSocket(sock, { cmd: 'queue.status' })
    expect(anon.json).toMatchObject({ status: 'error', error: { code: 'forbidden' } })
    expect((await overSocket(sock, { cmd: 'queue.status' }, 'own_wrong')).json.error.code).toBe('unauthorized')
    expect((await overSocket(sock, { cmd: 'queue.status' }, owner)).json.status).toBe('ok')
    // the owner token means nothing over TCP
    const tcp = await fetch(`http://127.0.0.1:${port}/v1/cmd`, { method: 'POST', headers: { authorization: `Bearer ${owner}` }, body: JSON.stringify({ cmd: 'queue.status' }) })
    expect(tcp.status).toBe(401)

    // an agent on the socket with its own token is an agent: inside its project yes, owner-only no
    const p = await project(h)
    await h.ok('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' })
    const agentToken = h.daemon.last().env.PRINCIPIA_TOKEN!
    expect((await overSocket(sock, { cmd: 'agent.list', args: { projectId: p.id } }, agentToken)).json.status).toBe('ok')
    expect((await overSocket(sock, { cmd: 'device.list', args: {} }, agentToken)).json.error.code).toBe('forbidden')

    // /v1/stream over the socket: the owner token in hello makes an owner connection (it may take the terminal)
    const ws = new WebSocket('ws+unix://' + sock + ':/v1/stream')
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ t: 'hello', protocol: '2.0', token: owner }))
    await nextMsg(ws, (m) => m.t === 'hello')
    ws.send(JSON.stringify({ t: 'sub', topics: ['queue'] }))
    await new Promise((r) => setTimeout(r, 50))
    const ev = nextMsg(ws, (m) => m.t === 'event' && m.event.body.type === 'queue.updated')
    await h.ok('queue.pause', {})
    await ev
    ws.close()

    // a restart writes a new owner token: the old one stops working
    await h.restart()
    await h.srv.listen()
    expect((await overSocket(sock, { cmd: 'queue.status' }, owner)).json.error.code).toBe('unauthorized')
    expect((await overSocket(sock, { cmd: 'queue.status' }, readFileSync(tokenFile, 'utf8').trim())).json.status).toBe('ok')
  })

  it('starts when the tailnet address is not up yet (boot before tailscaled), serving loopback and the socket', async () => {
    // 192.0.2.1 (TEST-NET-1) is on no interface: listening there fails with EADDRNOTAVAIL, as a tailnet IP does
    // before tailscaled is up. That used to make listen() throw, so principiad crash-looped at boot.
    const lines: string[] = []
    h = await harness({ config: { tailnetHost: '192.0.2.1' }, logWrite: (l: string) => lines.push(l) })
    const { port } = await h.srv.listen()
    expect(await (await fetch(`http://127.0.0.1:${port}/v1/health`)).json()).toMatchObject({ ok: true })
    expect((await overSocket(h.config.socketPath, { cmd: 'queue.status' }, h.srv.ownerToken())).json.status).toBe('ok')
    expect(lines.join('\n')).toMatch(/tailnet address is not up yet/)
  })

  it('refuses to start when the run dir is open to others or not a private directory', async () => {
    const shared = await harness()
    const dir = join(shared.dir, 'run')
    mkdirSync(dir, { mode: 0o700 })
    chmodSync(dir, 0o755)
    await shared.srv.close()
    h = await harness({ dir: shared.dir, config: { runDir: dir, socketPath: join(dir, 'p.sock') } })
    await expect(h.srv.listen()).rejects.toThrow(/mode 755; it must be 0700/)
    chmodSync(dir, 0o700)
    await h.srv.close()
    h = await harness({ dir: shared.dir, config: { runDir: dir, socketPath: join(dir, 'p.sock') } })
    await h.srv.listen()
    expect(statSync(join(dir, 'p.sock')).mode & 0o777).toBe(0o600)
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

describe('CORS for the Mac app', () => {
  it('answers preflights and allows only the configured origin', async () => {
    h = await harness({ config: { corsOrigins: ['app://principia'] } })
    const { port } = await h.srv.listen()
    const base = `http://127.0.0.1:${port}`
    const pre = await fetch(`${base}/v1/cmd`, { method: 'OPTIONS', headers: { origin: 'app://principia', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } })
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-origin')).toBe('app://principia')
    expect(pre.headers.get('access-control-allow-headers')).toContain('authorization')
    const ok = await fetch(`${base}/v1/health`, { headers: { origin: 'app://principia' } })
    expect(ok.headers.get('access-control-allow-origin')).toBe('app://principia')
    const other = await fetch(`${base}/v1/cmd`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: JSON.stringify({ cmd: 'queue.status' }) })
    expect(other.headers.get('access-control-allow-origin')).toBeNull()
  })
  it('sends no CORS headers when none is configured', async () => {
    h = await harness()
    const { port } = await h.srv.listen()
    const r = await fetch(`http://127.0.0.1:${port}/v1/health`, { headers: { origin: 'app://principia' } })
    expect(r.headers.get('access-control-allow-origin')).toBeNull()
  })
})

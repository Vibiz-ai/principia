import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { daemon } from '@principia/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { PackagedDaemonClient } from '../src/daemon/packaged.ts'

let server: Server | null = null
let client: PackagedDaemonClient | null = null
let dir = ''
afterEach(async () => {
  client?.close()
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
  if (dir) rmSync(dir, { recursive: true, force: true })
})

/** a minimal daemon speaking the socket protocol: hello, status, an error, events, and casts */
function fakeDaemonServer(path: string, seen: unknown[]): Promise<{ socks: Socket[] }> {
  const socks: Socket[] = []
  server = createServer((sock) => {
    socks.push(sock)
    sock.setEncoding('utf8')
    const reader = new daemon.LineReader((o: any) => {
      seen.push(o)
      if (o.t === 'hello') {
        sock.write(daemon.encodeLine({ t: 'hello', proto: 2, minor: 0, daemon: 'test-daemon', pid: 42, startedAt: new Date().toISOString(), features: [], retiring: false }))
      } else if (o.t === 'req' && o.m === 'status') {
        sock.write(daemon.encodeLine({ t: 'res', id: o.id, ok: true, r: { version: '1', proto: 2, minor: 0, pid: 42, startedAt: new Date().toISOString(), clients: 1, retiring: false, procs: [] } }))
        sock.write(daemon.encodeLine({ t: 'ev', e: 'data', proc: 'p1', start: 0, d: 'hi' }))
      } else if (o.t === 'req') {
        sock.write(daemon.encodeLine({ t: 'res', id: o.id, ok: false, e: { code: 'not_found', message: 'no such proc' } }))
      }
    })
    sock.on('data', (d: string) => reader.push(d))
  })
  return new Promise((r) => server!.listen(path, () => r({ socks })))
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10))
}

describe('PackagedDaemonClient (@principia/daemon client behind principiad)', () => {
  it('says hello, matches replies, maps errors, delivers events and casts, and reconnects', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dmn-'))
    const path = join(dir, 'daemon-v2.sock')
    const seen: any[] = []
    const { socks } = await fakeDaemonServer(path, seen)
    client = new PackagedDaemonClient({ runDir: dir, socketPath: path, clientName: 'test' })
    let connects = 0
    client.onConnect(() => connects++)
    const evs: any[] = []
    client.onEvent((e) => evs.push(e))
    await until(() => client!.connected())
    expect(seen[0]).toMatchObject({ t: 'hello', proto: 2, role: 'server', client: 'test' })
    expect(client.hello()?.pid).toBe(42)
    const st = await client.request('status', {})
    expect(st.pid).toBe(42)
    await until(() => evs.length > 0)
    expect(evs[0]).toMatchObject({ e: 'data', proc: 'p1', d: 'hi' })
    await expect(client.request('read', { procId: 'nope', from: 0 })).rejects.toMatchObject({ code: 'not_found' })
    client.cast('write', { procId: 'p1', data: 'x' })
    await until(() => seen.some((m) => m.t === 'cast'))
    expect(seen.find((m) => m.t === 'cast')).toMatchObject({ m: 'write', p: { procId: 'p1', data: 'x' } })
    // the daemon drops the connection: requests fail fast, then the client comes back
    socks[0]!.destroy()
    await until(() => !client!.connected())
    await expect(client.request('status', {})).rejects.toMatchObject({ code: 'unavailable' })
    await until(() => connects >= 2)
    expect(client.connected()).toBe(true)
  })
})

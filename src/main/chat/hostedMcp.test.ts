import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { HostedMcp, hostedServers, type McpChild } from './hostedMcp'

class FakeServer extends EventEmitter implements McpChild {
  got: Record<string, unknown>[] = []
  killed = false
  private out = new EventEmitter()
  stdout = { on: (_e: 'data', cb: (d: string) => void) => this.out.on('data', cb) }
  stderr = { on: () => undefined }
  stdin = {
    write: (s: string) => {
      for (const l of s.split('\n').filter(Boolean)) {
        const m = JSON.parse(l) as Record<string, unknown>
        this.got.push(m)
        // answers in two chunks, with a server notification and a server request first
        if (m.id !== undefined && m.method) {
          this.out.emit('data', '{"jsonrpc":"2.0","method":"notifications/message"}\n{"jsonrpc":"2.0","id":"srv1","method":"roots/list"}\n')
          const reply = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { echo: m.method } })
          this.out.emit('data', reply.slice(0, 10))
          this.out.emit('data', `${reply.slice(10)}\n`)
        }
      }
    },
    end: () => undefined
  }
  kill(): void {
    this.killed = true
  }
}

describe('hostedServers: what a local chat would spawn', () => {
  it('reads stdio servers from --mcp-config files and inline JSON, and the pre-allowed mcp tools', () => {
    const files: Record<string, string> = { '/x/hive.mcp.json': JSON.stringify({ mcpServers: { hive: { type: 'stdio', command: '/App', args: ['/a/mcp-hive.js'], env: { HIVE_LIVE_DIR: '/live' } }, web: { type: 'http', url: 'https://x' } } }) }
    const args = ['--settings', 's', '--mcp-config', '/x/hive.mcp.json', '{"mcpServers":{"gw":{"command":"/gw","args":[]}}}', '--allowedTools', 'mcp__hive__hq_overview,mcp__hive__hq_start_chat,Read', '--mcp-config=/missing', '--session-id', 'c']
    const { servers, allowed } = hostedServers(args, (p) => {
      if (!files[p]) throw new Error('ENOENT')
      return files[p]!
    })
    expect(servers).toEqual({ hive: { command: '/App', args: ['/a/mcp-hive.js'], env: { HIVE_LIVE_DIR: '/live' } }, gw: { command: '/gw', args: [] } })
    expect([...allowed]).toEqual(['mcp__hive__hq_overview', 'mcp__hive__hq_start_chat'])
  })
})

describe('HostedMcp', () => {
  it('starts the server on its first message with the session env, relays requests and notifications, and refuses server requests', async () => {
    const spawned: { cmd: string; env: Record<string, string> }[] = []
    const srv = new FakeServer()
    const h = new HostedMcp({ servers: { hive: { command: '/App', args: [], env: { HIVE_LIVE_DIR: '/live' } } }, allowed: new Set(), env: { HIVE_SESSION_ID: 's1' }, spawn: (cmd, _a, o) => (spawned.push({ cmd, env: o.env }), srv) })
    expect(await h.message('hive', { jsonrpc: '2.0', method: 'notifications/initialized' })).toEqual({ jsonrpc: '2.0', result: {}, id: 0 })
    expect(await h.message('hive', { jsonrpc: '2.0', id: 7, method: 'tools/list' })).toEqual({ jsonrpc: '2.0', id: 7, result: { echo: 'tools/list' } })
    expect(spawned).toEqual([{ cmd: '/App', env: { HIVE_SESSION_ID: 's1', HIVE_LIVE_DIR: '/live' } }])
    expect(srv.got.find((m) => m.id === 'srv1')).toMatchObject({ error: { code: -32601 } })
    expect(await h.message('nope', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).toMatchObject({ id: 1, error: { message: 'Unknown server: nope' } })
    h.close()
    expect(srv.killed).toBe(true)
    expect(await h.message('hive', { jsonrpc: '2.0', id: 8, method: 'tools/list' })).toMatchObject({ error: { message: 'This chat has ended.' } })
  })
  it('a server that dies answers its open calls with an error, and the next message starts it again', async () => {
    const servers: FakeServer[] = []
    const h = new HostedMcp({
      servers: { hive: { command: '/App', args: [] } },
      allowed: new Set(),
      env: {},
      spawn: () => {
        const s = new FakeServer()
        s.stdin.write = (l: string) => void s.got.push(JSON.parse(l) as Record<string, unknown>) // never answers
        servers.push(s)
        return s
      }
    })
    const open = h.message('hive', { jsonrpc: '2.0', id: 1, method: 'tools/call' })
    servers[0]!.emit('exit', 1)
    expect(await open).toMatchObject({ id: 1, error: { code: -32000 } })
    void h.message('hive', { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(servers).toHaveLength(2)
  })
})

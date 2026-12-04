/**
 * CLI-FIRST.md §10: `principia mcp` is attached to every session and step next to the hive server, as that session
 * (its token from the spawn tag), and a cloud chat's hosted copy is adopted by the reaper so the token's peer check
 * holds there too.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { principiaMcpServer, principiaToolNames, setPrincipiaCli, PRINCIPIA_MCP_SERVER } from '../mcpAttach'
import { attachForum } from '../../forum/attach'
import { hostedServers, HostedMcp, type McpChild } from '../../chat/hostedMcp'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'

const TAG = { HIVE_SPAWN_ID: 's_1', HIVE_USER_DATA: '/ud', PRINCIPIA_TOKEN: 'pct_x', PRINCIPIA_SOCKET: '/ud/run/principia.sock', PRINCIPIA_SCHEMA: '1.1' }

afterEach(() => setPrincipiaCli(null))

describe('principia mcp in every session', () => {
  it('is the CLI bundle run as node with the session\'s token and socket; nothing without the layer or a token', () => {
    expect(principiaMcpServer(TAG)).toBeNull()
    setPrincipiaCli({ execPath: '/App/Principia', script: '/App/out/main/principia-cli.js' })
    expect(principiaMcpServer(TAG)).toEqual({
      name: PRINCIPIA_MCP_SERVER,
      command: '/App/Principia',
      args: ['/App/out/main/principia-cli.js', 'mcp'],
      env: { ...TAG, ELECTRON_RUN_AS_NODE: '1', PRINCIPIA_MCP_ALIASES: '0' }
    })
    expect(principiaMcpServer({ HIVE_SPAWN_ID: 's_1' })).toBeNull()
  })

  it('joins the session\'s --mcp-config next to hive; claude pre-allows only the reads', () => {
    setPrincipiaCli({ execPath: '/App/Principia', script: '/App/cli.js' })
    const hive = { args: ['--mcp-config', '/live/hive.mcp.json', '--allowedTools', 'mcp__hive__task_get'], env: {}, files: [{ path: '/live/hive.mcp.json', content: JSON.stringify({ mcpServers: { hive: { type: 'stdio', command: 'node', args: ['hive.js'] } } }) }] }
    const att = attachForum('claude', principiaMcpServer(TAG)!, principiaToolNames('read'), hive, '/live/principia.mcp.json')!
    const cfg = JSON.parse(att.files[0]!.content) as { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> }
    expect(Object.keys(cfg.mcpServers)).toEqual(['hive', 'principia'])
    expect(cfg.mcpServers.principia!.env.PRINCIPIA_TOKEN).toBe('pct_x')
    const allowed = att.args[att.args.indexOf('--allowedTools') + 1]!.split(',')
    expect(allowed).toContain('mcp__principia__principia_task_list')
    expect(allowed).not.toContain('mcp__principia__principia_task_create')
    expect(principiaToolNames('all')).toContain('principia_task_create')
    expect(principiaToolNames('all')).not.toContain('principia_watch')
    // a cloud chat hosts every server of that config on this Mac, principia mcp included
    const hosted = hostedServers(att.args, (p) => att.files.find((f) => f.path === p)!.content)
    expect(Object.keys(hosted.servers)).toEqual(['hive', 'principia'])
  })
})

describe('a cloud chat\'s hosted principia mcp is that chat\'s (peer check)', () => {
  it('the reaper adopts the hosted server: the session token works from it, not from a stranger', async () => {
    const ps = (r: Partial<ProcRow>[]): ProcRow[] => r.map((x) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...x }) as ProcRow)
    const rows = ps([
      { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
      { pid: 300, ppid: 100, pgid: 100, command: 'node principia-cli.js mcp' },
      { pid: 400, ppid: 1, pgid: 400, command: 'stranger' }
    ])
    const table: ProcessTable = { snapshot: async () => rows, snapshotSync: () => rows, signal: () => true, cwds: async () => new Map() }
    const reaper = new Reaper({ userData: '/ud', table, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
    const check = makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p) })
    const tok: TokenInfo = { id: 'tok_1', ownerId: 's_cloud', caller: { kind: 'agent', companyId: 'co_a', sessionId: 's_cloud', agentId: null, runId: null, stepId: null, personId: 'founder' }, depth: 1, parentId: null, personId: 'founder', expiresAt: '' }
    await expect(check(tok, 300)).rejects.toMatchObject({ code: 'peer_refused' })
    // the hub spawns the hosted server and reports its pid
    const spawned: number[] = []
    const fake = (): McpChild => ({ stdin: { write: () => true, end: () => undefined }, stdout: { on: () => undefined }, on: () => undefined, kill: () => true, pid: 300 } as unknown as McpChild)
    const hub = new HostedMcp({ servers: { principia: { command: 'node', args: ['cli.js', 'mcp'] } }, allowed: new Set(), env: {}, spawn: fake, onSpawn: (pid) => { spawned.push(pid); reaper.adopt('s_cloud', pid) }, timeoutMs: 5 })
    void hub.message('principia', { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(spawned).toEqual([300])
    await expect(check(tok, 300)).resolves.toBeUndefined()
    await expect(check(tok, 400)).rejects.toMatchObject({ code: 'peer_refused' })
    hub.close()
  })
})

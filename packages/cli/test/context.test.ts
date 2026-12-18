import { describe, expect, it } from 'vitest'
import { COMMANDS } from '@principia/protocol'
import { run } from '../src/run.ts'
import { captureIo } from './fake-server.ts'

describe('agent-context', () => {
  it('describes every registry command as JSON', async () => {
    const { io, out } = captureIo({})
    expect(await run(['agent-context', '--json'], io)).toBe(0)
    const ctx = JSON.parse(out.stdout)
    expect(ctx.tool).toBe('principia')
    expect(ctx.protocol).toBe('2.0')
    expect(ctx.commands.map((c: { name: string }) => c.name)).toEqual(COMMANDS.map((c) => c.name))
    const send = ctx.commands.find((c: { name: string }) => c.name === 'agent.send')
    expect(send).toMatchObject({ cli: 'principia agent send', scope: 'guest', mutates: true, positionals: ['agent-id', 'text'] })
    expect(send.args.required).toEqual(['agentId', 'text'])
    expect(send.result).toBeUndefined()
    expect(ctx.exitCodes['3']).toMatch(/approve/)
    expect(ctx.local.map((l: { cli: string }) => l.cli.split(' ')[0])).toEqual(['hook', 'notify', 'agent-context', 'serve', 'service', 'login'])
  })

  it('gives one command in full, result schema included', async () => {
    const { io, out } = captureIo({})
    expect(await run(['agent-context', 'agent', 'wait', '--json'], io)).toBe(0)
    const { command } = JSON.parse(out.stdout)
    expect(command.maxWaitS).toBe(600)
    expect(command.result.properties.timedOut).toEqual({ type: 'boolean' })
  })

  it('prints readable help without --json', async () => {
    const { io, out } = captureIo({})
    expect(await run(['--help'], io)).toBe(0)
    expect(out.stdout).toMatch(/project env set/)
    expect(out.stdout).toMatch(/service install/)
  })
})

describe('login', () => {
  it('saves url and token 0600 and the CLI then uses them', async () => {
    const { mkdtempSync, rmSync, statSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const cfg = mkdtempSync(join(tmpdir(), 'pcli-cfg-'))
    try {
      const { io } = captureIo({ XDG_CONFIG_HOME: cfg })
      expect(await run(['login', '--url', 'http://100.64.0.1:7433', '--auth-token', 'dev-token'], io)).toBe(0)
      const p = join(cfg, 'principia', 'cli.json')
      expect(statSync(p).mode & 0o777).toBe(0o600)
      expect(JSON.parse(readFileSync(p, 'utf8'))).toEqual({ url: 'http://100.64.0.1:7433', token: 'dev-token' })
      const { resolveEndpoint } = await import('../src/transport.ts')
      expect(resolveEndpoint({}, { XDG_CONFIG_HOME: cfg, HOME: '/nonexistent' }, () => false)).toEqual({
        kind: 'http',
        url: 'http://100.64.0.1:7433',
        token: 'dev-token',
      })
    } finally {
      rmSync(cfg, { recursive: true, force: true })
    }
  })
})

describe('the unix socket and the owner token', () => {
  it('reads the owner token next to the socket on its own; an agent token or --auth-token wins', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { resolveEndpoint, readOwnerToken } = await import('../src/transport.ts')
    const run = mkdtempSync(join(tmpdir(), 'pcli-run-'))
    try {
      const sock = join(run, 'principiad-v2.sock')
      const env = { PRINCIPIA_RUN_DIR: run, HOME: '/nonexistent' }
      const exists = (p: string) => p === sock
      // no token file yet: the socket with no token (principiad then treats the caller as public)
      expect(resolveEndpoint({}, env, exists)).toEqual({ kind: 'socket', path: sock })
      writeFileSync(join(run, 'owner.token'), 'own_abc\n', { mode: 0o600 })
      expect(readOwnerToken(sock)).toBe('own_abc')
      expect(resolveEndpoint({}, env, exists)).toEqual({ kind: 'socket', path: sock, token: 'own_abc' })
      expect(resolveEndpoint({ socket: sock }, { HOME: '/nonexistent' }, exists)).toEqual({ kind: 'socket', path: sock, token: 'own_abc' })
      // an agent's own token (AGENT_ENV) is never swapped for the owner's
      expect(resolveEndpoint({ socket: sock }, { ...env, PRINCIPIA_TOKEN: 'agt-token' }, exists)).toEqual({ kind: 'socket', path: sock, token: 'agt-token' })
      expect(resolveEndpoint({ authToken: 'dev' }, env, exists)).toEqual({ kind: 'socket', path: sock, token: 'dev' })
    } finally {
      rmSync(run, { recursive: true, force: true })
    }
  })
})

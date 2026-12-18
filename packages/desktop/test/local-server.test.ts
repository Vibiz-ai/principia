import { describe, expect, it } from 'vitest'
import { csp } from '../src/serve.ts'
import {
  cliShimScript,
  deviceKeys,
  ensureDeviceToken,
  findOnPath,
  localPaths,
  mergePath,
  nodeRuntime,
  parseMarkedPath,
  pickPort,
  resolveLoginPath,
  serverEnv,
  shq,
  type CmdCall,
} from '../src/local-server.ts'

const UD = '/Users/me/Library/Application Support/Principia 2'

describe('paths', () => {
  it('keeps everything under the app folder, the run dir inside it', () => {
    const p = localPaths(UD, 501)
    expect(p.dataDir).toBe(`${UD}/server`)
    expect(p.runDir).toBe(`${UD}/server/run`)
    expect(p.cliShim).toBe(`${UD}/server/bin/principia`)
    expect(p.logFile).toBe(`${UD}/server/principiad.log`)
    expect(p.daemonLogFile).toBe(`${UD}/server/daemon.log`)
  })
  it('moves the run dir to /tmp when the socket path would be too long for macOS', () => {
    const p = localPaths(`/Users/${'x'.repeat(60)}/Library/Application Support/Principia 2`, 502)
    expect(p.runDir).toBe('/tmp/principia-2-502')
    expect(p.dataDir.startsWith('/Users/xxx')).toBe(true)
  })
})

describe('PATH', () => {
  it('reads the login shell PATH between markers, ignoring what rc files print', () => {
    expect(parseMarkedPath('welcome!\n__PRINCIPIA_PATH__/a:/b__PRINCIPIA_PATH__\nbye')).toBe('/a:/b')
    expect(parseMarkedPath('nothing')).toBeNull()
  })
  it('merges without duplicates, the shell first', () => {
    expect(mergePath('/a:/b', ['/b', '/c'], '/usr/bin:/a', null)).toBe('/a:/b:/c:/usr/bin')
  })
  it('asks the login shell once with -ilc and adds the usual folders', async () => {
    const calls: Array<[string, string[]]> = []
    const r = await resolveLoginPath({
      shell: '/bin/zsh',
      home: '/Users/me',
      current: '/usr/bin:/bin',
      run: async (file, args) => {
        calls.push([file, args])
        return 'motd\n__PRINCIPIA_PATH__/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin__PRINCIPIA_PATH__'
      },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe('/bin/zsh')
    expect(calls[0]![1][0]).toBe('-ilc')
    expect(r.fromShell).toBe(true)
    expect(r.path.split(':').slice(0, 3)).toEqual(['/Users/me/.local/bin', '/opt/homebrew/bin', '/usr/bin'])
    expect(r.path).toContain('/usr/local/bin')
  })
  it('falls back to the usual folders when the shell fails (Finder gives a minimal PATH)', async () => {
    const r = await resolveLoginPath({ shell: undefined, home: '/Users/me', current: '/usr/bin:/bin:/usr/sbin:/sbin', run: async () => Promise.reject(new Error('timeout')) })
    expect(r.fromShell).toBe(false)
    expect(r.path.split(':')).toEqual(expect.arrayContaining(['/opt/homebrew/bin', '/usr/local/bin', '/Users/me/.local/bin', '/usr/bin']))
  })
  it('finds a binary on the PATH', () => {
    const exists = new Set(['/opt/homebrew/bin/gh', '/Users/me/.local/bin/claude'])
    const path = '/usr/bin:/Users/me/.local/bin:/opt/homebrew/bin'
    expect(findOnPath('claude', path, (f) => exists.has(f))).toBe('/Users/me/.local/bin/claude')
    expect(findOnPath('gh', path, (f) => exists.has(f))).toBe('/opt/homebrew/bin/gh')
    expect(findOnPath('codex', path, (f) => exists.has(f))).toBeNull()
  })
})

describe('port', () => {
  it('takes 7433 when free, the next free one when not, and fails when none is', async () => {
    expect(await pickPort(7433, async () => true)).toBe(7433)
    const busy = new Set([7433, 7434])
    expect(await pickPort(7433, async (p) => !busy.has(p))).toBe(7435)
    await expect(pickPort(7433, async () => false, 3)).rejects.toThrow(/7433-7435/)
  })
})

describe('environment', () => {
  const paths = localPaths(UD, 501)
  const rt = nodeRuntime('/Applications/Principia 2.app/Contents/MacOS/Principia 2', undefined)
  const env = serverEnv({
    paths,
    port: 7433,
    path: '/Users/me/.local/bin:/usr/bin',
    webDir: '/Applications/Principia 2.app/Contents/Resources/web',
    nodePath: '/Applications/Principia 2.app/Contents/Resources/server/modules',
    runtimeEnv: rt.env,
    base: { HOME: '/Users/me', USER: 'me', SHELL: '/bin/zsh', TMPDIR: '/var/folders/x/T/', PRINCIPIA_RELAY_URL: 'https://relay', SECRET_THING: 'x', ELECTRON_NO_ATTACH_CONSOLE: '1' },
    bins: { claude: '/Users/me/.local/bin/claude', codex: null, gh: '/opt/homebrew/bin/gh', vibiz: null },
    serverName: 'This Mac (mbp)',
  })
  it('runs on Electron\'s Node unless another Node is named', () => {
    expect(rt).toEqual({ file: '/Applications/Principia 2.app/Contents/MacOS/Principia 2', env: { ELECTRON_RUN_AS_NODE: '1' } })
    expect(nodeRuntime('/x', '/opt/homebrew/bin/node')).toEqual({ file: '/opt/homebrew/bin/node', env: {} })
  })
  it('points principiad at the app folder, the port, the login PATH and the found CLIs', () => {
    expect(env).toMatchObject({
      HOME: '/Users/me',
      PATH: '/Users/me/.local/bin:/usr/bin',
      NODE_PATH: '/Applications/Principia 2.app/Contents/Resources/server/modules',
      ELECTRON_RUN_AS_NODE: '1',
      PRINCIPIA_DATA_DIR: `${UD}/server`,
      PRINCIPIA_RUN_DIR: `${UD}/server/run`,
      PRINCIPIA_PORT: '7433',
      PRINCIPIA_HOOK_BIN: `${UD}/server/bin/principia`,
      PRINCIPIA_CLAUDE_BIN: '/Users/me/.local/bin/claude',
      PRINCIPIA_GH_BIN: '/opt/homebrew/bin/gh',
      PRINCIPIA_WEB_DIR: '/Applications/Principia 2.app/Contents/Resources/web',
      PRINCIPIA_SERVER_NAME: 'This Mac (mbp)',
      PRINCIPIA_CORS_ORIGINS: 'app://principia',
    })
  })
  it('never passes the app\'s whole env: no relay (this server stays on the Mac), nothing unknown', () => {
    expect(env.PRINCIPIA_RELAY_URL).toBeUndefined()
    expect(env.SECRET_THING).toBeUndefined()
    expect(env.ELECTRON_NO_ATTACH_CONSOLE).toBeUndefined()
    expect(env.PRINCIPIA_CODEX_BIN).toBeUndefined()
  })
  it('writes a CLI shim that runs the bundled CLI against this run dir', () => {
    const s = cliShimScript({ runtimeFile: rt.file, runtimeEnv: rt.env, cliScript: '/Applications/Principia 2.app/Contents/Resources/server/bin/principia.mjs', runDir: paths.runDir })
    expect(s.startsWith('#!/bin/sh\n')).toBe(true)
    expect(s).toContain(`PRINCIPIA_RUN_DIR="\${PRINCIPIA_RUN_DIR:-${UD}/server/run}"`)
    expect(s).toContain(`ELECTRON_RUN_AS_NODE=1 exec '/Applications/Principia 2.app/Contents/MacOS/Principia 2' '/Applications/Principia 2.app/Contents/Resources/server/bin/principia.mjs' "$@"`)
    expect(shq("a'b c")).toBe(`'a'\\''b c'`)
  })
  it('lets the window talk to the local server (CSP)', () => {
    const c = csp('https://relay.example.run.app', 7433)
    expect(c).toContain("connect-src 'self' https://relay.example.run.app wss://relay.example.run.app http://127.0.0.1:7433 ws://127.0.0.1:7433")
    expect(csp('https://relay.example.run.app')).not.toContain('127.0.0.1')
  })
})

describe('the app pairs with its own server', () => {
  const keys = () => ({ signPublicKey: 'S'.repeat(43), boxPublicKey: 'B'.repeat(43) })
  function fakeServer(valid: Set<string>) {
    const calls: string[] = []
    const http = (token: string | null): CmdCall => async (cmd, args) => {
      calls.push(`http:${cmd}:${token ?? '-'}`)
      if (cmd === 'status') return valid.has(token ?? '') ? { ok: true, result: { serverId: 'srv_mac' } } : { ok: false, error: { code: 'unauthorized', message: 'unknown token' } }
      if (cmd === 'device.pair.complete') {
        expect(args).toMatchObject({ pairingId: 'pair_1', secret: 'sekrit-sekrit-sekrit', platform: 'web', signPublicKey: 'S'.repeat(43) })
        valid.add('dev_tok_new')
        return { ok: true, result: { token: 'dev_tok_new', device: { id: 'dev_1' } } }
      }
      return { ok: false, error: { code: 'unknown_command', message: cmd } }
    }
    const owner: CmdCall = async (cmd) => {
      calls.push(`owner:${cmd}`)
      return { ok: true, result: { pairingId: 'pair_1', qr: { secret: 'sekrit-sekrit-sekrit', serverId: 'srv_mac' } } }
    }
    return { http, owner, calls }
  }
  it('pairs once through the owner socket when it has no token', async () => {
    const f = fakeServer(new Set())
    const r = await ensureDeviceToken({ stored: null, http: f.http, owner: f.owner, name: 'app', keys })
    expect(r).toEqual({ token: 'dev_tok_new', deviceId: 'dev_1', serverId: 'srv_mac' })
    expect(f.calls).toEqual(['owner:device.pair.start', 'http:device.pair.complete:-'])
  })
  it('reuses a stored token that still works', async () => {
    const f = fakeServer(new Set(['dev_tok_old']))
    const r = await ensureDeviceToken({ stored: { token: 'dev_tok_old', deviceId: 'dev_0', serverId: 'srv_mac' }, http: f.http, owner: f.owner, name: 'app', keys })
    expect(r.token).toBe('dev_tok_old')
    expect(f.calls).toEqual(['http:status:dev_tok_old'])
  })
  it('pairs again when the stored token was revoked', async () => {
    const f = fakeServer(new Set())
    const r = await ensureDeviceToken({ stored: { token: 'dev_tok_old', deviceId: 'dev_0', serverId: 'srv_mac' }, http: f.http, owner: f.owner, name: 'app', keys })
    expect(r.token).toBe('dev_tok_new')
  })
  it('makes real 32-byte public keys', () => {
    const k = deviceKeys()
    expect(Buffer.from(k.signPublicKey, 'base64url')).toHaveLength(32)
    expect(Buffer.from(k.boxPublicKey, 'base64url')).toHaveLength(32)
  })
})

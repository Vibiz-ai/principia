/**
 * CLI-FIRST.md §13.2 over the real socket: the CLI's client against the command socket with a session token, watch
 * streaming after its reply, and the `principia` launcher on PATH (token never in argv).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { callOnce, callStream } from '../../../cli/client'
import { run } from '../../../cli/run'
import type { CallResult } from '../../../shared/commands/types'
import { launcherScript, withCliOnPath, writeCliLauncher } from '../cliBin'
import { startCommandSocket } from '../socket'
import { AGENT_A, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip

d('the CLI over the command socket', () => {
  it('a session token works end to end; watch streams events after its reply and stops on close', async () => {
    const listeners: ((e: string, p: unknown) => void)[] = []
    const f = makeFixture({ cli: { onEvent: (fn) => (listeners.push(fn), () => void listeners.splice(listeners.indexOf(fn), 1)) } })
    const { token } = f.tokens.mintWithCaller(AGENT_A, { ownerId: 's_agenta' })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcli-'))
    const sock = path.join(dir, 'p.sock')
    const s = await startCommandSocket({ path: sock, handle: (env, peerPid, stream) => f.layer.call(env, { kind: 'socket', token: env.token ?? null, peerPid, stream }) })
    try {
      const r = await callOnce(sock, { v: 1, command: ['agent-context'], token }, 5000)
      expect(r).toMatchObject({ ok: true, result: { caller: { kind: 'agent' } } })

      const lines: unknown[] = []
      let reply: CallResult | null = null
      const w = callStream(sock, { v: 1, command: ['watch'], token }, (x) => (reply = x), (l) => lines.push(l))
      for (let i = 0; i < 50 && !listeners.length; i++) await new Promise((res) => setTimeout(res, 10))
      expect(listeners).toHaveLength(1)
      listeners[0]!('session:updated', { id: 's_agenta', companyId: 'co_acme' })
      listeners[0]!('session:updated', { id: 's_agentb', companyId: 'co_beta' })
      for (let i = 0; i < 50 && !lines.length; i++) await new Promise((res) => setTimeout(res, 10))
      expect(reply).toMatchObject({ ok: true, result: { watching: true } })
      expect(lines).toEqual([expect.objectContaining({ event: 'session:updated', companyId: 'co_acme' })])
      w.close()
      await w.done
      for (let i = 0; i < 50 && listeners.length; i++) await new Promise((res) => setTimeout(res, 10))
      expect(listeners).toHaveLength(0)

      // the CLI itself: token from the env, exit 0, then a revoked token is exit 5
      const out: string[] = []
      const io = { env: { PRINCIPIA_SOCKET: sock, PRINCIPIA_TOKEN: token, HIVE_SPAWN_ID: 's_agenta' }, out: (x: string) => void out.push(x), err: () => undefined, call: callOnce, stream: async () => undefined }
      expect(await run(['version', '--json'], io)).toBe(0)
      expect(JSON.parse(out.join('\n'))).toMatchObject({ ok: true, meta: { caller: 'agent:co_acme/s_agenta' } })
      f.tokens.revokeOwner('s_agenta')
      expect(await run(['version'], io)).toBe(5)
    } finally {
      await s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the principia launcher (§3.2)', () => {
  it('runs the CLI bundle with this binary as node; never holds a token', () => {
    const t = launcherScript('/Apps/Principia.app/Contents/MacOS/Principia', "/x/out/main/principia-cli.js", '/u/run/principia.sock')
    expect(t).toMatch(/^#!\/bin\/sh/)
    expect(t).toContain(`ELECTRON_RUN_AS_NODE=1 exec '/Apps/Principia.app/Contents/MacOS/Principia' '/x/out/main/principia-cli.js' "$@"`)
    expect(t).toContain(': "${PRINCIPIA_SOCKET:=/u/run/principia.sock}"')
    expect(t).not.toMatch(/pct_|PRINCIPIA_TOKEN/)
  })

  it('is written to <userData>/run/bin and put first on PATH once', () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pbin-'))
    try {
      expect(writeCliLauncher({ userData: ud, execPath: '/bin/sh', cliScript: path.join(ud, 'missing.js'), socketPath: '/s' })).toBeNull()
      fs.writeFileSync(path.join(ud, 'cli.js'), '')
      const dir = writeCliLauncher({ userData: ud, execPath: '/bin/sh', cliScript: path.join(ud, 'cli.js'), socketPath: '/s' })!
      expect(dir).toBe(path.join(ud, 'run', 'bin'))
      const st = fs.statSync(path.join(dir, 'principia'))
      expect(st.mode & 0o777).toBe(0o755)
      const env = withCliOnPath({ PRINCIPIA_BIN: dir, PATH: `/usr/bin:${dir}:/bin` })
      expect(env.PATH).toBe(`${dir}:/usr/bin:/bin`)
      expect(withCliOnPath({ ...env }).PATH).toBe(env.PATH)
      expect(withCliOnPath({ PATH: '/usr/bin' }).PATH).toBe('/usr/bin')
    } finally {
      fs.rmSync(ud, { recursive: true, force: true })
    }
  })

  it('ships in the app as Contents/Resources/bin/principia', () => {
    const root = path.join(__dirname, '../../../..')
    const shim = fs.readFileSync(path.join(root, 'build/bin/principia'), 'utf8')
    expect(shim).toContain('app.asar/out/main/principia-cli.js')
    expect(fs.statSync(path.join(root, 'build/bin/principia')).mode & 0o111).toBeTruthy()
    expect(fs.readFileSync(path.join(root, 'electron-builder.yml'), 'utf8')).toMatch(/- from: build\/bin\n\s+to: bin/)
    expect(fs.readFileSync(path.join(root, 'electron.vite.config.ts'), 'utf8')).toContain("'principia-cli': resolve(__dirname, 'src/cli/main.ts')")
  })
})

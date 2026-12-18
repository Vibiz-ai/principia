import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DaemonServer } from '../src/server.ts'
import { DaemonClient } from '../src/client.ts'
import { loadNodePty } from '../src/pty.ts'
import { detectMemoryCap, parseShow, systemdMemoryCap, type MemoryCapTools } from '../src/memcap.ts'
import { readSessionsFiles } from '../src/sessions.ts'
import { BASE_ENV, collect, tmpDir, until } from './helpers.ts'

const spawnPty = loadNodePty()
const servers: DaemonServer[] = []
const clients: DaemonClient[] = []

afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const s of servers.splice(0)) await s.close({ kill: true })
})

/**
 * A fake systemd-run that logs its args and execs what follows `--` (like the real one in --scope mode), and a fake
 * systemctl that logs its args and answers `show` from a file the test writes.
 */
function fakeSystemd(o: { runFails?: string } = {}): MemoryCapTools & { dir: string; runLog: string; ctlLog: string; showFile: string } {
  const dir = tmpDir('fsd-')
  const runLog = path.join(dir, 'run.log')
  const ctlLog = path.join(dir, 'ctl.log')
  const showFile = path.join(dir, 'show')
  const systemdRun = path.join(dir, 'systemd-run')
  const systemctl = path.join(dir, 'systemctl')
  fs.writeFileSync(
    systemdRun,
    o.runFails
      ? `#!/bin/sh\necho "${o.runFails}" >&2\nexit 1\n`
      : `#!/bin/sh\necho "$@" >> '${runLog}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    systemctl,
    `#!/bin/sh\necho "$@" >> '${ctlLog}'\nif [ "$2" = show ]; then if [ -f '${showFile}' ]; then cat '${showFile}'; else printf 'ActiveState=inactive\\nResult=success\\n'; fi; fi\nexit 0\n`,
    { mode: 0o755 },
  )
  return { dir, runLog, ctlLog, showFile, systemdRun, systemctl }
}

const read = (f: string): string => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')

describe('memory caps', () => {
  it('parses systemctl show', () => {
    expect(parseShow('ActiveState=failed\nResult=oom-kill\n')).toEqual({ ActiveState: 'failed', Result: 'oom-kill' })
  })

  it('is off on a Mac without tools, and off (with the reason) where systemd-run cannot make scopes', async () => {
    const mac = await detectMemoryCap({ platform: 'darwin' })
    expect(mac.available).toBe(false)
    expect(mac.reason).toMatch(/darwin/)
    const broken = fakeSystemd({ runFails: 'Failed to connect to bus: No medium found' })
    const off = await detectMemoryCap({ platform: 'linux', tools: broken })
    expect(off.available).toBe(false)
    expect(off.reason).toContain('Failed to connect to bus')
    const missing = await detectMemoryCap({ platform: 'linux', tools: { systemdRun: '/nonexistent/systemd-run', systemctl: '/nonexistent/systemctl' } })
    expect(missing.available).toBe(false)
  })

  it('wraps a spawn in a capped scope and reports an oom kill', async () => {
    const fake = fakeSystemd()
    const cap = await detectMemoryCap({ platform: 'linux', tools: fake })
    expect(cap.available).toBe(true)
    expect(read(fake.runLog)).toContain('--user --scope --quiet -p MemoryMax=64M -p MemorySwapMax=0 -- true')

    const runDir = tmpDir()
    const server = new DaemonServer({ runDir, version: 't', spawnPty, memoryCap: cap, systemdEnv: { XDG_RUNTIME_DIR: '/run/user/1000' }, exit: () => undefined })
    await server.listen()
    servers.push(server)
    const c = await DaemonClient.connect(server.socketPath, { client: 't' })
    clients.push(c)
    expect(c.hello.features).toContain('memory-cap')

    const info = await c.request('spawn', {
      procId: 'agt_hog-1',
      file: '/bin/sh',
      args: ['-c', 'echo "xdg=$XDG_RUNTIME_DIR key=$API_KEY"; read line; exit 137'],
      cwd: '/tmp',
      env: { ...BASE_ENV, API_KEY: 'k' },
      memoryMaxMb: 256,
    })
    expect(info.scope).toMatch(/^principia-agt_hog-1-[0-9a-f]{6}\.scope$/)
    const out = await collect(c, 'agt_hog-1')
    await until(() => out.text().includes('xdg=/run/user/1000 key=k'), 'the capped process ran with its env and the systemd env')
    expect(read(fake.runLog)).toContain(`--user --scope --quiet --unit ${info.scope} -p MemoryMax=256M -p MemorySwapMax=0 -- /bin/sh -c`)
    expect(readSessionsFiles(runDir)[0]!.body.procs[0]!.scope).toBe(info.scope)

    // the kernel killed it inside its scope: systemd marks the scope failed with Result=oom-kill
    fs.writeFileSync(fake.showFile, 'ActiveState=failed\nResult=oom-kill\n')
    c.write('agt_hog-1', 'go\n')
    await until(() => out.exits.length > 0, 'exit')
    expect(out.exits[0]).toMatchObject({ code: 137, oom: true })
    const ctl = read(fake.ctlLog)
    expect(ctl).toContain(`--user show ${info.scope} -p ActiveState -p Result`)
    expect(ctl).toContain(`--user reset-failed ${info.scope}`)
    expect((await c.request('list', {})).procs[0]!.exited).toMatchObject({ oom: true })
  })

  it('a capped process that exits normally is not oom; no cap asked = no scope', async () => {
    const fake = fakeSystemd()
    const cap = await detectMemoryCap({ platform: 'linux', tools: fake })
    const server = new DaemonServer({ runDir: tmpDir(), version: 't', spawnPty, memoryCap: cap, exit: () => undefined })
    await server.listen()
    servers.push(server)
    const c = await DaemonClient.connect(server.socketPath, { client: 't' })
    clients.push(c)
    const capped = await c.request('spawn', { procId: 'ok', file: '/bin/sh', args: ['-c', 'exit 0'], cwd: '/tmp', env: BASE_ENV, memoryMaxMb: 128 })
    const plain = await c.request('spawn', { procId: 'plain', file: '/bin/sh', args: ['-c', 'exit 0'], cwd: '/tmp', env: BASE_ENV })
    expect(capped.scope).not.toBeNull()
    expect(plain.scope).toBeNull()
    const exits = await until(async () => {
      const ps = (await c.request('list', {})).procs
      return ps.every((p) => p.exited) ? ps : null
    }, 'both exit')
    expect(exits.map((p) => p.exited?.oom)).toEqual([false, false])
    expect(read(fake.ctlLog)).not.toContain('reset-failed')
  })

  it('falls back to a plain spawn when caps are not available, and says so', async () => {
    const warnings: string[] = []
    const cap = await detectMemoryCap({ platform: 'linux', tools: fakeSystemd({ runFails: 'no user manager' }) })
    const server = new DaemonServer({ runDir: tmpDir(), version: 't', spawnPty, memoryCap: cap, exit: () => undefined, log: { info: () => undefined, warn: (m) => warnings.push(m) } })
    await server.listen()
    servers.push(server)
    const c = await DaemonClient.connect(server.socketPath, { client: 't' })
    clients.push(c)
    expect(c.hello.features).not.toContain('memory-cap')
    const info = await c.request('spawn', { procId: 'u', file: '/bin/sh', args: ['-c', 'echo uncapped'], cwd: '/tmp', env: BASE_ENV, memoryMaxMb: 256 })
    expect(info.scope).toBeNull()
    const out = await collect(c, 'u')
    await until(() => out.text().includes('uncapped'), 'output')
    expect(warnings.some((w) => w.includes('memory cap asked for but not available'))).toBe(true)
  })

  it('settle stops a scope whose children outlive its main process', async () => {
    const fake = fakeSystemd()
    fs.writeFileSync(fake.showFile, 'ActiveState=active\nResult=success\n')
    const cap = systemdMemoryCap(fake, { settleMs: 150, pollMs: 20 })
    expect(await cap.settle('principia-x-000000.scope')).toEqual({ oom: false })
    expect(read(fake.ctlLog)).toContain('--user stop principia-x-000000.scope')
  })
})

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { run } from '../src/run.ts'
import { serve, serviceFiles } from '../src/service.ts'
import { captureIo } from './fake-server.ts'

const dir = mkdtempSync(join(tmpdir(), 'pcli-svc-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function fakeBin(name: string, script: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${script}\n`)
  chmodSync(p, 0o755)
  return p
}

describe('service install', () => {
  const daemonBin = fakeBin('principia-daemon', 'exit 0')
  const serverBin = fakeBin('principiad', 'echo "args:$*"; exit 7')

  it('linux: two systemd user units sharing a preserved runtime dir', () => {
    const out = serviceFiles({ platform: 'linux', home: '/home/u', daemonBin, serverBin, path: '/usr/bin:/bin' })
    expect(out.files.map((f) => f.path)).toEqual([
      '/home/u/.config/systemd/user/principia-daemon.service',
      '/home/u/.config/systemd/user/principiad.service',
    ])
    const [d, s] = out.files.map((f) => f.content)
    expect(d).toContain(`ExecStart="${daemonBin}"`)
    expect(s).toContain(`ExecStart="${serverBin}"`)
    for (const u of [d, s]) {
      expect(u).toContain('Environment="PRINCIPIA_RUN_DIR=%t/principia"')
      expect(u).toContain('RuntimeDirectoryPreserve=yes')
      expect(u).toContain('WantedBy=default.target')
    }
    // the daemon stops only itself (it ends its agents) and never loops when another daemon owns the socket
    expect(d).toContain('KillMode=mixed')
    expect(d).toContain('RestartPreventExitStatus=3')
    // principiad restarts alone: its agents stay in the daemon
    expect(s).toContain('KillMode=process')
    expect(s).toContain('EnvironmentFile=-%h/.config/principia/principiad.env')
    expect(s).toContain('Restart=always')
    // principiad wants the daemon but does not bind to it: either restarts alone
    expect(s).toContain('After=principia-daemon.service')
    expect(s).not.toContain('BindsTo')
    expect(out.next[1]).toEqual(['systemctl', '--user', 'enable', '--now', 'principia-daemon.service', 'principiad.service'])
  })

  it('macOS: two LaunchAgents', () => {
    const out = serviceFiles({ platform: 'darwin', home: '/Users/u', daemonBin, serverBin, path: '/usr/bin' })
    expect(out.files.map((f) => f.path)).toEqual([
      '/Users/u/Library/LaunchAgents/dev.principia.daemon.plist',
      '/Users/u/Library/LaunchAgents/dev.principia.server.plist',
    ])
    expect(out.files[1]!.content).toContain(`<string>${serverBin}</string>`)
    expect(out.files[1]!.content).toContain('<key>PRINCIPIA_RUN_DIR</key><string>/Users/u/.principia/run</string>')
    expect(out.files[0]!.content).toContain('<key>KeepAlive</key><true/>')
  })

  it('writes the files into HOME (Linux) via the CLI', async () => {
    const home = join(dir, 'home')
    const { io, out } = captureIo({ HOME: home, PATH: dir })
    expect(await run(['service', 'install', '--json'], { ...io, platform: 'linux' })).toBe(0)
    const res = JSON.parse(out.stdout)
    expect(res.written).toHaveLength(2)
    expect(readFileSync(join(home, '.config/systemd/user/principiad.service'), 'utf8')).toContain(serverBin)
    expect(statSync(join(home, '.config/systemd/user/principiad.service')).mode & 0o777).toBe(0o644)
  })

  it('macOS install makes a private run dir; --dry-run writes nothing', async () => {
    const home = join(dir, 'mac')
    const dry = captureIo({ HOME: home, PATH: dir })
    expect(await run(['service', 'install', '--dry-run'], { ...dry.io, platform: 'darwin' })).toBe(0)
    expect(dry.out.stdout).toContain('dev.principia.daemon.plist')
    expect(existsSync(home)).toBe(false)
    const real = captureIo({ HOME: home, PATH: dir })
    expect(await run(['service', 'install'], { ...real.io, platform: 'darwin' })).toBe(0)
    expect(statSync(join(home, '.principia/run')).mode & 0o777).toBe(0o700)
  })

  it('refuses when a binary is missing', async () => {
    const { io, out } = captureIo({ HOME: join(dir, 'x'), PATH: '/nonexistent' })
    expect(await run(['service', 'install'], { ...io, platform: 'linux' })).toBe(1)
    expect(out.stderr).toMatch(/cannot find principia-daemon and principiad/)
  })
})

describe('serve', () => {
  it('runs principiad from PRINCIPIA_SERVER_BIN and returns its exit code', async () => {
    const bin = fakeBin('fake-principiad', 'exit 7')
    expect(await serve(['--port', '1'], { PATH: '', PRINCIPIA_SERVER_BIN: bin }, () => {})).toBe(7)
  })

  it('says so when principiad is not installed', async () => {
    let err = ''
    expect(await serve([], { PATH: '/nonexistent' }, (s) => (err += s))).toBe(1)
    expect(err).toMatch(/principiad not found/)
  })
})

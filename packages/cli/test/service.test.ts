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

  it('linux: a daemon template unit and principiad, ordered and sharing a preserved runtime dir', () => {
    const out = serviceFiles({ home: '/home/u', daemonBin, serverBin, path: '/usr/bin:/bin' })
    expect(out.files.map((f) => f.path)).toEqual([
      '/home/u/.config/systemd/user/principia-daemon@.service',
      '/home/u/.config/systemd/user/principiad.service',
    ])
    const [d, s] = out.files.map((f) => f.content)
    expect(d).toContain(`ExecStart="${daemonBin}" --run-dir %t/principia`)
    // a new instance retires the running daemon first (handover)
    expect(d).toContain(`ExecStartPre="${daemonBin}" --run-dir %t/principia --retire-current`)
    expect(s).toContain(`ExecStart="${serverBin}"`)
    for (const u of [d, s]) {
      expect(u).toContain('Environment="PRINCIPIA_RUN_DIR=%t/principia"')
      expect(u).toContain('WantedBy=default.target')
    }
    // only principiad owns the runtime dir: a daemon instance stopping must not remove the other one's socket
    expect(s).toContain('RuntimeDirectoryPreserve=yes')
    expect(d).not.toContain('RuntimeDirectory=')
    // the daemon stops only itself (it ends its agents) and never loops when another daemon owns the socket
    expect(d).toContain('KillMode=mixed')
    expect(d).toContain('RestartPreventExitStatus=3')
    // principiad restarts alone: its agents stay in the daemon; it stops before the daemon at shutdown
    expect(s).toContain('KillMode=process')
    expect(s).toContain('EnvironmentFile=-%h/.config/principia/principiad.env')
    expect(s).toContain('Restart=always')
    expect(d).toContain('Before=principiad.service')
    expect(s).not.toContain('principia-daemon.service')
    expect(s).not.toContain('BindsTo')
    expect(out.next[1]).toEqual(['systemctl', '--user', 'enable', '--now', 'principia-daemon@main.service', 'principiad.service'])
  })

  it('the reference unit files agree with what service install writes', () => {
    const root = join(import.meta.dirname, '..', '..')
    const ref = readFileSync(join(root, 'server', 'systemd', 'principiad.service'), 'utf8')
    const refDaemon = readFileSync(join(root, 'daemon', 'systemd', 'principia-daemon@.service'), 'utf8')
    expect(ref).not.toMatch(/^(Wants|After)=.*principia-daemon/m)
    expect(refDaemon).toMatch(/^Before=principiad\.service$/m)
    expect(refDaemon).toMatch(/^ExecStartPre=.*--retire-current$/m)
    expect(refDaemon).not.toMatch(/^RuntimeDirectory=/m)
  })

  it('refuses a Mac: the server runs on Linux only', async () => {
    const home = join(dir, 'mac')
    const { io, out } = captureIo({ HOME: home, PATH: dir })
    expect(await run(['service', 'install', '--dry-run'], { ...io, platform: 'darwin' })).toBe(2)
    expect(out.stderr).toMatch(/Linux server/)
    expect(existsSync(home)).toBe(false)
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

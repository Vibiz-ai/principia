/**
 * `principia serve` and `principia service install`.
 *
 * serve      runs principiad in the foreground (signals forwarded, its exit code returned).
 * service    writes one unit per process: the session daemon and principiad are separate units so that restarting
 *            or upgrading principiad never touches the daemon (and the agents' PTYs it holds).
 *              Linux:  ~/.config/systemd/user/principia-daemon.service + principiad.service
 *                      (shared runtime dir %t/principia, kept across restarts; PRINCIPIA_RUN_DIR points at it)
 *              macOS:  ~/Library/LaunchAgents/dev.principia.daemon.plist + dev.principia.server.plist
 *                      (run dir ~/.principia/run, logs ~/.principia/logs)
 */
import { spawn } from 'node:child_process'
import { accessSync, constants, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { BINARIES } from '@principia/protocol'
import type { Env } from './transport.ts'

export const DEFAULT_SERVER_BIN = BINARIES.server
export const DEFAULT_DAEMON_BIN = BINARIES.daemon

/** The absolute path of an executable: as given when it has a slash, else the first match on PATH. */
export function which(name: string, env: Env): string | null {
  if (name.includes('/')) {
    const p = resolve(name)
    try {
      accessSync(p, constants.X_OK)
      return p
    } catch {
      return null
    }
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const p = join(dir, name)
    try {
      accessSync(p, constants.X_OK)
      return p
    } catch {
      // next
    }
  }
  return null
}

/** Runs principiad with inherited stdio until it exits. */
export function serve(args: string[], env: Env, stderr: (s: string) => void): Promise<number> {
  const bin = which(env.PRINCIPIA_SERVER_BIN || DEFAULT_SERVER_BIN, env)
  if (!bin) {
    stderr(`principiad not found (looked for ${env.PRINCIPIA_SERVER_BIN || `"${DEFAULT_SERVER_BIN}" on PATH`}); install @principia/server or set PRINCIPIA_SERVER_BIN\n`)
    return Promise.resolve(1)
  }
  return new Promise((resolveExit) => {
    const child = spawn(bin, args, { stdio: 'inherit', env: env as NodeJS.ProcessEnv })
    const forward = (sig: NodeJS.Signals) => () => child.kill(sig)
    const handlers = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((sig) => {
      const h = forward(sig)
      process.on(sig, h)
      return [sig, h] as const
    })
    const cleanup = (): void => {
      for (const [sig, h] of handlers) process.off(sig, h)
    }
    child.on('error', (e) => {
      cleanup()
      stderr(`cannot start principiad: ${e.message}\n`)
      resolveExit(1)
    })
    child.on('exit', (code, signal) => {
      cleanup()
      resolveExit(code ?? (signal ? 128 + signalNumber(signal) : 1))
    })
  })
}

function signalNumber(sig: NodeJS.Signals): number {
  return ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[sig] ?? 0
}

export interface ServiceSpec {
  platform: 'linux' | 'darwin'
  home: string
  daemonBin: string
  serverBin: string
  /** PATH for the units: the daemon spawns claude/codex, which must be found there */
  path: string
}

export interface UnitFile {
  path: string
  content: string
  mode: number
}

const systemdQuote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function systemdUnit(description: string, exec: string, path: string, extraUnit: string[], service: string[]): string {
  return [
    '[Unit]',
    `Description=${description}`,
    ...extraUnit,
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${systemdQuote(exec)}`,
    'Environment="PRINCIPIA_RUN_DIR=%t/principia"',
    `Environment=${systemdQuote(`PATH=${path}`)}`,
    // both units share the run dir (sockets); keep it when either one stops
    'RuntimeDirectory=principia',
    'RuntimeDirectoryMode=0700',
    'RuntimeDirectoryPreserve=yes',
    'UMask=0077',
    ...service,
    'RestartSec=2',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

function launchAgent(label: string, exec: string, spec: ServiceSpec, runDir: string, logDir: string, name: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(exec)}</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PRINCIPIA_RUN_DIR</key><string>${xml(runDir)}</string>
    <key>PATH</key><string>${xml(spec.path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(join(logDir, `${name}.log`))}</string>
  <key>StandardErrorPath</key><string>${xml(join(logDir, `${name}.log`))}</string>
</dict>
</plist>
`
}

export const LAUNCHD_LABELS = { daemon: 'dev.principia.daemon', server: 'dev.principia.server' } as const
export const SYSTEMD_UNITS = { daemon: 'principia-daemon.service', server: 'principiad.service' } as const

export function serviceFiles(spec: ServiceSpec): { files: UnitFile[]; dirs: string[]; next: string[][] } {
  if (!isAbsolute(spec.daemonBin) || !isAbsolute(spec.serverBin)) throw new Error('service binaries must be absolute paths')
  if (spec.platform === 'linux') {
    const dir = join(spec.home, '.config', 'systemd', 'user')
    return {
      dirs: [dir],
      files: [
        {
          path: join(dir, SYSTEMD_UNITS.daemon),
          // SIGTERM to the daemon only (it ends its agents itself); exit 3 = another daemon already owns the socket
          content: systemdUnit('Principia session daemon (agent terminals)', spec.daemonBin, spec.path, [], [
            'KillMode=mixed',
            'TimeoutStopSec=10',
            'Restart=on-failure',
            'RestartPreventExitStatus=3',
          ]),
          mode: 0o644,
        },
        {
          path: join(dir, SYSTEMD_UNITS.server),
          content: systemdUnit('Principia server (principiad)', spec.serverBin, spec.path, [
            `Wants=${SYSTEMD_UNITS.daemon}`,
            `After=${SYSTEMD_UNITS.daemon}`,
          ], [
            // settings and secrets (relay URL, tailnet, prices, sandbox model key): 0600, never in the unit itself
            'EnvironmentFile=-%h/.config/principia/principiad.env',
            // agents live in the session daemon: stopping or restarting principiad never touches them
            'KillMode=process',
            'Restart=always',
          ]),
          mode: 0o644,
        },
      ],
      next: [
        ['systemctl', '--user', 'daemon-reload'],
        ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNITS.daemon, SYSTEMD_UNITS.server],
      ],
    }
  }
  const agents = join(spec.home, 'Library', 'LaunchAgents')
  const runDir = join(spec.home, '.principia', 'run')
  const logDir = join(spec.home, '.principia', 'logs')
  const daemonPlist = join(agents, `${LAUNCHD_LABELS.daemon}.plist`)
  const serverPlist = join(agents, `${LAUNCHD_LABELS.server}.plist`)
  return {
    dirs: [agents, runDir, logDir],
    files: [
      { path: daemonPlist, content: launchAgent(LAUNCHD_LABELS.daemon, spec.daemonBin, spec, runDir, logDir, 'daemon'), mode: 0o644 },
      { path: serverPlist, content: launchAgent(LAUNCHD_LABELS.server, spec.serverBin, spec, runDir, logDir, 'principiad'), mode: 0o644 },
    ],
    next: [
      ['launchctl', 'bootstrap', `gui/${process.getuid?.() ?? 501}`, daemonPlist],
      ['launchctl', 'bootstrap', `gui/${process.getuid?.() ?? 501}`, serverPlist],
    ],
  }
}

/** Writes the files (run dir 0700). Returns what it wrote. */
export function writeServiceFiles(out: ReturnType<typeof serviceFiles>): string[] {
  for (const d of out.dirs) mkdirSync(d, { recursive: true, mode: d.endsWith(join('.principia', 'run')) ? 0o700 : 0o755 })
  for (const f of out.files) {
    mkdirSync(dirname(f.path), { recursive: true })
    writeFileSync(f.path, f.content, { mode: f.mode })
  }
  return out.files.map((f) => f.path)
}

/** Runs the follow-up commands (systemctl / launchctl) when asked with --start. */
export function runCommands(cmds: string[][], env: Env): Promise<number> {
  return cmds.reduce<Promise<number>>(
    (prev, [cmd, ...args]) =>
      prev.then(
        (code) =>
          code !== 0
            ? code
            : new Promise((res) => {
                const c = spawn(cmd!, args, { stdio: 'inherit', env: env as NodeJS.ProcessEnv })
                c.on('error', () => res(1))
                c.on('exit', (code) => res(code ?? 1))
              }),
      ),
    Promise.resolve(0),
  )
}

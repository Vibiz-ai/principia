/**
 * `principia serve` and `principia service install`.
 *
 * serve      runs principiad in the foreground (signals forwarded, its exit code returned).
 * service    writes one unit per process: the session daemon and principiad are separate units so that restarting
 *            or upgrading principiad never touches the daemon (and the agents' PTYs it holds).
 *              ~/.config/systemd/user/principia-daemon@.service (enabled as principia-daemon@main) + principiad.service
 *              (shared runtime dir %t/principia, kept across restarts; PRINCIPIA_RUN_DIR points at it). Linux only.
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
  home: string
  daemonBin: string
  serverBin: string
  /** PATH for the units: the daemon spawns claude/codex, which must be found there */
  path: string
  /** the daemon unit's instance name (one instance per daemon build; a new one hands over from the old) */
  daemonInstance?: string
}

export interface UnitFile {
  path: string
  content: string
  mode: number
}

const systemdQuote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

export const SYSTEMD_UNITS = { daemonTemplate: 'principia-daemon@.service', server: 'principiad.service' } as const
export const daemonUnit = (instance: string): string => `principia-daemon@${instance}.service`

/**
 * The two systemd user units, matching the reference files in packages/{daemon,server}/systemd:
 *  - principia-daemon@.service: a template, one instance per daemon build. Starting a new instance first retires the
 *    running one (ExecStartPre `--retire-current`): it keeps its agents until they end, principiad talks to both.
 *    No RuntimeDirectory= here: systemd would remove the shared run dir (and the other instance's socket) on stop.
 *  - principiad.service: ordered after every daemon instance (they say Before=principiad.service), so at shutdown
 *    principiad stops first and never sees its agents' shutdown exits as failures.
 * The server runs on Linux only (§1): memory caps and scopes need systemd.
 */
export function serviceFiles(spec: ServiceSpec): { files: UnitFile[]; dirs: string[]; next: string[][] } {
  if (!isAbsolute(spec.daemonBin) || !isAbsolute(spec.serverBin)) throw new Error('service binaries must be absolute paths')
  const dir = join(spec.home, '.config', 'systemd', 'user')
  const instance = spec.daemonInstance ?? 'main'
  const env = ['Environment="PRINCIPIA_RUN_DIR=%t/principia"', `Environment=${systemdQuote(`PATH=${spec.path}`)}`, 'UMask=0077']
  const daemon = [
    '[Unit]',
    'Description=Principia session daemon (%i)',
    'Before=principiad.service',
    '',
    '[Service]',
    'Type=simple',
    ...env,
    `ExecStartPre=${systemdQuote(spec.daemonBin)} --run-dir %t/principia --retire-current`,
    `ExecStart=${systemdQuote(spec.daemonBin)} --run-dir %t/principia`,
    // SIGTERM to the daemon only (it ends its agents itself); exit 3 = another daemon already owns the socket
    'KillMode=mixed',
    'TimeoutStopSec=10',
    'Restart=on-failure',
    'RestartSec=2',
    'RestartPreventExitStatus=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
  const server = [
    '[Unit]',
    'Description=Principia server (principiad)',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${systemdQuote(spec.serverBin)}`,
    ...env,
    // the shared run dir (sockets); kept when principiad stops
    'RuntimeDirectory=principia',
    'RuntimeDirectoryMode=0700',
    'RuntimeDirectoryPreserve=yes',
    // settings and secrets (relay URL, tailnet, prices, sandbox model key): 0600, never in the unit itself
    'EnvironmentFile=-%h/.config/principia/principiad.env',
    // agents live in the session daemon: stopping or restarting principiad never touches them
    'KillMode=process',
    'Restart=always',
    'RestartSec=2',
    // long-polls are cut on stop; never wait the default 90 s
    'TimeoutStopSec=15',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
  return {
    dirs: [dir],
    files: [
      { path: join(dir, SYSTEMD_UNITS.daemonTemplate), content: daemon, mode: 0o644 },
      { path: join(dir, SYSTEMD_UNITS.server), content: server, mode: 0o644 },
    ],
    next: [
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', daemonUnit(instance), SYSTEMD_UNITS.server],
    ],
  }
}

/** Writes the files (run dir 0700). Returns what it wrote. */
export function writeServiceFiles(out: ReturnType<typeof serviceFiles>): string[] {
  for (const d of out.dirs) mkdirSync(d, { recursive: true, mode: 0o755 })
  for (const f of out.files) {
    mkdirSync(dirname(f.path), { recursive: true })
    writeFileSync(f.path, f.content, { mode: f.mode })
  }
  return out.files.map((f) => f.path)
}

/** Runs the follow-up commands (systemctl) when asked with --start. */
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

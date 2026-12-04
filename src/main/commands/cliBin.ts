/**
 * CLI-FIRST.md §3.2: the `principia` command on every session's PATH. At startup Principia writes
 * `<userData>/run/bin/principia`, a launcher that runs this build's CLI bundle (out/main/principia-cli.js) with this
 * build's own binary as node (the Forum shim's pattern), and gives every session and step `PRINCIPIA_BIN` with that
 * folder; the spawn env puts it first on PATH. The token is never in the launcher: it is in the session's env only.
 */
import fs from 'node:fs'
import path from 'node:path'

export const CLI_BIN_ENV = 'PRINCIPIA_BIN'
export const CLI_NAME = 'principia'

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** The launcher's text (pure). The socket is the session's (PRINCIPIA_SOCKET), else this app's. */
export function launcherScript(execPath: string, cliScript: string, socketPath: string, userData?: string): string {
  // the socket and the data folder (where `principia login` keeps the paired token) are this instance's together: a
  // dev or QA instance's launcher never reads or writes the installed app's token file
  const ud = userData ?? (path.basename(socketPath) === 'principia.sock' && path.basename(path.dirname(socketPath)) === 'run' ? path.dirname(path.dirname(socketPath)) : null)
  const sh = (v: string): string => v.replace(/(["$`\\])/g, '\\$1')
  return [
    '#!/bin/sh',
    '# principia: Principia\'s command line (CLI-FIRST.md). Written by Principia at startup; do not edit.',
    ...(ud
      ? [`if [ -z "\${PRINCIPIA_SOCKET:-}" ]; then`, `  PRINCIPIA_SOCKET="${sh(socketPath)}"`, `  HIVE_USER_DATA="${sh(ud)}"`, '  export HIVE_USER_DATA', 'fi']
      : [`: "\${PRINCIPIA_SOCKET:=${sh(socketPath)}}"`]),
    'export PRINCIPIA_SOCKET',
    `ELECTRON_RUN_AS_NODE=1 exec ${q(execPath)} ${q(cliScript)} "$@"`,
    ''
  ].join('\n')
}

/** Writes `<userData>/run/bin/principia`; returns its folder, or null when the CLI bundle is missing or the write failed. */
export function writeCliLauncher(o: { userData: string; execPath: string; cliScript: string; socketPath: string; log?: { warn(m: string, meta?: Record<string, unknown>): void } }): string | null {
  try {
    if (!fs.existsSync(o.cliScript)) {
      o.log?.warn('commands: principia CLI bundle missing; no principia on PATH', { cliScript: o.cliScript })
      return null
    }
    const dir = path.join(o.userData, 'run', 'bin')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, CLI_NAME)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, launcherScript(o.execPath, o.cliScript, o.socketPath, o.userData), { mode: 0o755 })
    fs.renameSync(tmp, file)
    return dir
  } catch (e) {
    o.log?.warn('commands: could not write the principia launcher', { e: String(e) })
    return null
  }
}

/** Puts PRINCIPIA_BIN first on the env's PATH (once). Mutates and returns env. */
export function withCliOnPath<T extends Record<string, string | undefined>>(env: T): T {
  const bin = env[CLI_BIN_ENV]
  if (!bin) return env
  const cur = env.PATH ?? process.env.PATH ?? '/usr/bin:/bin'
  if (cur.split(':')[0] !== bin) (env as Record<string, string>).PATH = `${bin}:${cur.split(':').filter((p) => p !== bin).join(':')}`
  return env
}

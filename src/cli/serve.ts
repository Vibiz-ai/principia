/**
 * CLI-FIRST.md §13.3: `principia serve` and `principia serve service install|status|uninstall`, run by the CLI itself
 * (they start or install Principia, so they cannot go through it). `serve restore …` is a normal command and is not
 * handled here.
 *
 *   principia serve               Principia headless in this terminal (no window); Ctrl-C stops it
 *   principia serve --detach      start it in the background and return once it answers
 *   principia serve service install|status|uninstall   the macOS LaunchAgent (starts at login, again after a crash)
 *
 * The data folder is HIVE_USER_DATA when set (a test instance), else the installed app's. Pure apart from the injected
 * io (tests use fakes; nothing here touches launchctl or ~/Library in a test).
 */
import path from 'node:path'
import { EXIT } from '../shared/commands/types'
import { appCommand, appEnv, parseLaunchctlPrint, plistPathFor, renderPlist, serveLogPath, serviceLabel } from '../main/runtime/serve'

export interface ServeIo {
  env: Record<string, string | undefined>
  out(s: string): void
  err(s: string): void
  execPath: string
  /** the folder of the CLI bundle (out/main) */
  cliDir: string
  home: string
  uid: number
  /** the data folder this CLI talks to */
  userData: string
  /** Principia's anonymous status over its socket; null when nothing answers */
  ping(): Promise<Record<string, unknown> | null>
  /** runs a command with this terminal's stdio; resolves with its exit code */
  run(file: string, args: string[], env: Record<string, string>): Promise<number>
  /** starts a command in the background, its output appended to `logPath` */
  spawnDetached(file: string, args: string[], env: Record<string, string>, logPath: string): void
  exec(file: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>
  fs: { exists(p: string): boolean; write(p: string, text: string): void; remove(p: string): void; mkdir(p: string): void }
  sleep(ms: number): Promise<void>
}

const HELP = [
  'principia serve: run Principia without its window (headless)',
  '',
  'Usage:',
  '  principia serve                      headless in this terminal; Ctrl-C stops it',
  '  principia serve --detach             start it in the background, return once it answers',
  '  principia serve service install      a LaunchAgent: starts at login and again after a crash',
  '  principia serve service status       is it installed and running (--json)',
  '  principia serve service uninstall    stop it and remove the LaunchAgent',
  '  principia serve restore status|pause|resume   sessions coming back after a restart (a Principia command)',
  '',
  'The data folder is HIVE_USER_DATA when set, else the installed app\'s. Opening Principia while it runs shows its window.'
].join('\n')

/** Is this argv one the CLI runs itself? (`serve`, `serve --detach`, `serve service …`, their --help) */
export function isLocalServe(args: readonly string[]): boolean {
  if (args[0] !== 'serve') return false
  const rest = args.slice(1).filter((a) => a !== '--json')
  return rest.length === 0 || rest[0]!.startsWith('-') || rest[0] === 'service' || rest[0] === 'help'
}

/** How many times a failed bootstrap is tried again (launchd still tearing the old job down) */
const BOOTSTRAP_RETRIES = 10

/** Waits (up to ~15 s) until launchd no longer knows `target` (a bootout is asynchronous). */
async function waitGone(io: ServeIo, target: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const p = await io.exec('launchctl', ['print', target])
    if (p.code !== 0) return
    await io.sleep(500)
  }
}

export async function runServe(args: readonly string[], io: ServeIo): Promise<number> {
  const json = args.includes('--json')
  const rest = args.slice(1).filter((a) => a !== '--json')
  if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') {
    io.out(HELP)
    return EXIT.ok
  }
  // an agent never starts or installs Principia: only the founder, from their own terminal
  if (io.env.HIVE_SPAWN_ID) {
    io.err('principia: serve runs only from your own terminal, not inside a Principia session')
    return EXIT.forbidden
  }
  const cmd = appCommand(io.execPath, io.cliDir)
  const env = appEnv(io.env)
  const label = serviceLabel(io.userData)
  const plist = plistPathFor(io.home, label)
  const logPath = serveLogPath(io.userData)
  const domain = `gui/${io.uid}`
  const ownData = !!io.env.HIVE_USER_DATA?.trim()

  if (rest[0] === 'service') {
    const verb = rest[1]
    if (verb === 'install') {
      // §13.3: a Principia already holding this data folder outside the service (its window, or `serve --detach`)
      // makes the service's own process hit the single-instance lock and quit 0, so launchd never starts it again and
      // nothing is supervised. Refuse until that one is quit; a running service of this label is replaced as before.
      const answer = await io.ping()
      if (answer) {
        const p0 = await io.exec('launchctl', ['print', `${domain}/${label}`])
        const st0 = p0.code === 0 ? parseLaunchctlPrint(p0.stdout) : null
        if (!st0 || st0.state !== 'running') {
          io.err(`principia: Principia is already running for this data folder outside the service${answer.pid ? ` (pid ${answer.pid})` : ''}. Quit it first (⌘Q in its window, or stop the \`serve --detach\` one), then run principia serve service install again: the service could not start while it holds the data folder, and nothing would be supervised.`)
          return EXIT.error
        }
      }
      io.fs.mkdir(path.dirname(plist))
      io.fs.mkdir(path.dirname(logPath))
      // a service installed before is replaced (bootout fails harmlessly when there is none). bootout returns before
      // launchd has torn the job down, and a bootstrap of the same label until then fails ("5: Input/output error"):
      // wait until `print` no longer finds it, and retry the bootstrap while it still says so.
      const out0 = await io.exec('launchctl', ['bootout', `${domain}/${label}`])
      if (out0.code === 0) await waitGone(io, `${domain}/${label}`)
      io.fs.write(plist, renderPlist({ label, command: cmd, userData: ownData ? io.userData : null, logPath }))
      let r = await io.exec('launchctl', ['bootstrap', domain, plist])
      for (let i = 0; r.code !== 0 && i < BOOTSTRAP_RETRIES; i++) {
        await io.sleep(500)
        await waitGone(io, `${domain}/${label}`)
        r = await io.exec('launchctl', ['bootstrap', domain, plist])
      }
      if (r.code !== 0) {
        io.err(`principia: launchctl could not start the service: ${(r.stderr || r.stdout).trim()}`)
        return EXIT.error
      }
      const out = { installed: true, label, plist, log: logPath, dataFolder: io.userData }
      io.out(json ? JSON.stringify(out, null, 2) : `Installed ${label}\nIt starts at login and again if it crashes. Logs: ${logPath}\nprincipia serve service status`)
      return EXIT.ok
    }
    if (verb === 'status') {
      const installed = io.fs.exists(plist)
      const p = await io.exec('launchctl', ['print', `${domain}/${label}`])
      const loaded = p.code === 0
      const st = loaded ? parseLaunchctlPrint(p.stdout) : { state: null, pid: null, lastExit: null }
      const answer = await io.ping()
      const out = { label, installed, loaded, state: st.state, pid: st.pid, lastExit: st.lastExit, answering: !!answer, app: answer, plist, dataFolder: io.userData }
      if (json) io.out(JSON.stringify(out, null, 2))
      else io.out([`${label}: ${installed ? 'installed' : 'not installed'}${loaded ? `, ${st.state ?? 'loaded'}${st.pid ? ` (pid ${st.pid})` : ''}` : ''}`, `Principia ${answer ? 'answers' : 'does not answer'} on its socket.`].join('\n'))
      return installed || loaded ? EXIT.ok : EXIT.error
    }
    if (verb === 'uninstall') {
      const r = await io.exec('launchctl', ['bootout', `${domain}/${label}`])
      const had = io.fs.exists(plist)
      if (had) io.fs.remove(plist)
      const out = { uninstalled: had || r.code === 0, label }
      io.out(json ? JSON.stringify(out, null, 2) : had || r.code === 0 ? `Removed ${label}` : `${label} was not installed`)
      return EXIT.ok
    }
    io.err(`principia: serve service ${verb ?? ''}: use install, status or uninstall`)
    return EXIT.usage
  }

  const detach = rest.includes('--detach')
  const unknown = rest.filter((a) => a !== '--detach')
  if (unknown.length) {
    io.err(`principia: serve: unknown ${unknown.join(' ')}\n\n${HELP}`)
    return EXIT.usage
  }
  const already = await io.ping()
  if (already) {
    io.err(`principia: Principia already runs for this data folder (pid ${String(already.pid ?? '?')}${already.headless ? ', headless' : ''})`)
    return EXIT.error
  }
  if (!detach) return io.run(cmd.file, cmd.args, env)
  io.fs.mkdir(path.dirname(logPath))
  io.spawnDetached(cmd.file, cmd.args, env, logPath)
  for (let i = 0; i < 120; i++) {
    await io.sleep(500)
    const s = await io.ping()
    if (s) {
      io.out(json ? JSON.stringify(s, null, 2) : `Principia is running headless (pid ${String(s.pid ?? '?')}). Logs: ${logPath}`)
      return EXIT.ok
    }
  }
  io.err(`principia: Principia did not answer within 60 s. See ${logPath}`)
  return EXIT.unreachable
}

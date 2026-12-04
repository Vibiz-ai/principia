/**
 * CLI-FIRST.md §13.3: `principia serve` and its macOS LaunchAgent. Pure helpers shared by the app (is this process
 * headless?) and the CLI (which command starts the app, the plist, what `launchctl print` says). No Electron imports:
 * the CLI bundle uses them.
 *
 * Headless = the same app binary started with `--headless`: no window, no Dock icon, no menu bar icon; the command
 * socket, the engine, schedules, Slack and the phone run as usual. Opening Principia while it runs shows that
 * process's window (the single-instance lock is per data folder). The LaunchAgent's label carries a hash of the data
 * folder, so a test instance (HIVE_USER_DATA) never replaces the founder's own service.
 */
import { createHash } from 'node:crypto'
import path from 'node:path'

export const HEADLESS_FLAG = '--headless'
export const SERVICE_PREFIX = 'ai.vibiz.principia'

export function isHeadless(argv: readonly string[], env: Record<string, string | undefined>): boolean {
  return argv.includes(HEADLESS_FLAG) || env.PRINCIPIA_HEADLESS === '1'
}

/** `ai.vibiz.principia.<first 8 hex of sha256(userData)>` */
export function serviceLabel(userData: string): string {
  return `${SERVICE_PREFIX}.${createHash('sha256').update(path.resolve(userData)).digest('hex').slice(0, 8)}`
}
export const plistPathFor = (home: string, label: string): string => path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)

export interface AppCommand {
  file: string
  args: string[]
  packaged: boolean
}

/**
 * How to start this Principia: a packaged app's binary loads its own app.asar (the CLI bundle sits inside it); a dev
 * build is Electron with out/main/index.js, next to the CLI bundle.
 */
export function appCommand(execPath: string, cliDir: string): AppCommand {
  if (cliDir.split(path.sep).includes('app.asar')) return { file: execPath, args: [HEADLESS_FLAG], packaged: true }
  return { file: execPath, args: [path.join(cliDir, 'index.js'), HEADLESS_FLAG], packaged: false }
}

/** The env the app starts with: the CLI's own variables (node mode, a session's token) never reach it. */
export function appEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue
    if (k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('PRINCIPIA_') || k === 'HIVE_SPAWN_ID') continue
    out[k] = v
  }
  return out
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The LaunchAgent: started at login and when it crashes (not after a clean quit), its output in logs/serve.log. */
export function renderPlist(o: { label: string; command: AppCommand; userData: string | null; logPath: string }): string {
  const args = [o.command.file, ...o.command.args].map((a) => `    <string>${xml(a)}</string>`).join('\n')
  const env = o.userData ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>HIVE_USER_DATA</key>\n    <string>${xml(o.userData)}</string>\n  </dict>\n` : ''
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(o.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    args,
    '  </array>',
    env.trimEnd(),
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(o.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(o.logPath)}</string>`,
    '</dict>',
    '</plist>',
    ''
  ]
    .filter((l) => l !== '')
    .join('\n')
    .concat('\n')
}

/** What `launchctl print gui/<uid>/<label>` says about a service (the parts we show). */
export function parseLaunchctlPrint(text: string): { state: string | null; pid: number | null; lastExit: string | null } {
  const one = (re: RegExp): string | null => re.exec(text)?.[1]?.trim() ?? null
  const pid = one(/^\s*pid = (\d+)/m)
  return { state: one(/^\s*state = (.+)$/m), pid: pid ? Number(pid) : null, lastExit: one(/^\s*last exit code = (.+)$/m) }
}

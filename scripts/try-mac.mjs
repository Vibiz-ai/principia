/**
 * Try the current checkout as the real Principia on this Mac, without a release.
 *
 *   npm run try               build → sign with this Mac's Developer ID → swap into /Applications → reopen
 *   npm run try -- --restore  put the backed-up release build back
 *
 * Signed with the same Developer ID and bundle id as a release, so macOS treats it as the same app: the Keychain
 * (saved sign-ins, encrypted keys) and the data folder keep working, with no prompts. No notarization: that is only
 * needed for downloaded files, and a local build carries no quarantine flag.
 *
 * The first `try` copies the installed release aside (~/Library/Caches/principia-try/Principia-release.app). The next
 * real release replaces the tried build through the normal updater, or `--restore` does it now.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { signApp } from './mac-sign.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const installed = '/Applications/Principia.app'
const cache = path.join(os.homedir(), 'Library', 'Caches', 'principia-try')
const backup = path.join(cache, 'Principia-release.app')
const t0 = Date.now()
const step = (m) => console.log(`\n[${Math.round((Date.now() - t0) / 1000)}s] ${m}`)

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: opts.quiet ? 'pipe' : 'inherit', env: { ...process.env, ...opts.env } })
  if (r.status !== 0 && !opts.allowFail) {
    console.error(`\n✗ ${cmd} ${args.join(' ')} failed (${r.status})${opts.quiet ? `\n${r.stderr || r.stdout}` : ''}`)
    process.exit(1)
  }
  return r
}
const running = () => run('pgrep', ['-f', `${installed}/Contents/MacOS/Principia$`], { quiet: true, allowFail: true }).status === 0

function quitPrincipia() {
  if (!running()) return
  step('Quitting Principia')
  run('osascript', ['-e', 'tell application "Principia" to quit'], { quiet: true, allowFail: true })
  for (let i = 0; i < 40 && running(); i++) spawnSync('sleep', ['0.5'])
  if (running()) {
    console.log('  still running after 20s (frozen?), forcing it')
    run('pkill', ['-9', '-f', `${installed}/Contents/MacOS/Principia`], { quiet: true, allowFail: true })
    spawnSync('sleep', ['1'])
  }
}

function swapIn(app) {
  quitPrincipia()
  const tmp = `${installed}.try-new`
  fs.rmSync(tmp, { recursive: true, force: true })
  run('ditto', [app, tmp])
  fs.rmSync(installed, { recursive: true, force: true })
  fs.renameSync(tmp, installed)
  step('Opening Principia')
  run('open', [installed])
}

const version = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
const appVersion = (app) =>
  run('defaults', ['read', path.join(app, 'Contents', 'Info.plist'), 'CFBundleShortVersionString'], { quiet: true, allowFail: true }).stdout.trim()

if (process.argv.includes('--restore')) {
  if (!fs.existsSync(backup)) {
    console.error(`No backed-up release at ${backup}. Download the latest from https://github.com/Vibiz-ai/principia/releases/latest`)
    process.exit(1)
  }
  step(`Restoring the release build (${appVersion(backup)})`)
  swapIn(backup)
  step('Done: back on the release build')
  process.exit(0)
}

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  console.error('npm run try is for Apple Silicon Macs')
  process.exit(1)
}

// the Developer ID that signs releases; without it the Keychain would treat the build as a different app
const ids = run('security', ['find-identity', '-v', '-p', 'codesigning'], { quiet: true }).stdout
const dev = /^\s*\d+\)\s+([0-9A-F]{40})\s+"Developer ID Application:[^"]*"/m.exec(ids)
if (!dev) {
  console.error('No "Developer ID Application" identity in the login keychain. npm run dev runs from source instead.')
  process.exit(1)
}

const sha = run('git', ['rev-parse', '--short', 'HEAD'], { quiet: true }).stdout.trim()
const dirty = run('git', ['status', '--porcelain'], { quiet: true }).stdout.trim() ? '+local changes' : ''
step(`Building Principia ${version()} from ${sha}${dirty}`)
run('npm', ['run', '-s', 'build'])
run('node', ['scripts/verify-no-fake-slack.cjs'], { quiet: true })
const outDir = path.join(cache, 'build')
fs.rmSync(outDir, { recursive: true, force: true })
run(
  'npx',
  ['electron-builder', '--mac', 'dir', '--arm64', '--config', 'electron-builder.yml', '--publish', 'never', `-c.directories.output=${outDir}`, '-c.mac.identity=null', '-c.mac.notarize=false'],
  { env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' } }
)
const app = path.join(outDir, 'mac-arm64', 'Principia.app')

step('Signing with this Mac\'s Developer ID')
signApp({
  app,
  identity: dev[1],
  entitlements: path.join(root, 'build', 'entitlements.mac.plist'),
  entitlementsInherit: path.join(root, 'build', 'entitlements.mac.inherit.plist'),
  exec: (cmd, argv, { quiet = false } = {}) => {
    const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 64 << 20 })
    return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, status: r.status, quiet }
  }
})
run('codesign', ['--verify', '--deep', '--strict', app], { quiet: true })

if (fs.existsSync(installed) && !fs.existsSync(backup)) {
  step(`Backing up the installed release (${appVersion(installed)}) to ${backup}`)
  fs.mkdirSync(cache, { recursive: true })
  run('ditto', [installed, backup])
}

swapIn(app)
step(`Done: Principia ${version()} from ${sha}${dirty} is running. Undo with: npm run try -- --restore`)

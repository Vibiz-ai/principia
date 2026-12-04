/**
 * CLI-FIRST.md §12.5: the iOS Simulator through `xcrun simctl` only (list, boot, shutdown, install, launch, open-url,
 * screenshot, record start|stop, logs). Screenshots and recordings go to the business's artifacts (the caller names
 * the file; artifactSave.ts picks the folder). Taps and typing are not here. No Electron import.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { HiveError } from '../../shared/errors'

export interface SimDevice {
  udid: string
  name: string
  /** "iOS 26.2" */
  runtime: string
  state: string
  available: boolean
  deviceType: string | null
}

export type SimExec = (args: readonly string[], o?: { timeoutMs?: number; maxBuffer?: number }) => Promise<{ code: number; stdout: string; stderr: string }>
export interface SimRecorderProc {
  pid?: number
  kill(signal: NodeJS.Signals): boolean
  /** resolves with the exit code */
  exited: Promise<number | null>
  stderr(): string
}
export type SimSpawn = (args: readonly string[]) => SimRecorderProc

/** `xcrun simctl <args>` with a timeout; never throws for a non-zero exit (code says). ENOENT → xcode_missing. */
export const defaultSimExec: SimExec = (args, o = {}) =>
  new Promise((resolve, reject) => {
    execFile('xcrun', ['simctl', ...args], { timeout: o.timeoutMs ?? 60_000, maxBuffer: o.maxBuffer ?? 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null
      if (e && e.code === 'ENOENT') return reject(xcodeMissing())
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })

export const defaultSimSpawn: SimSpawn = (args) => {
  const child: ChildProcess = spawn('xcrun', ['simctl', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
  let err = ''
  child.stderr?.on('data', (d: Buffer) => {
    if (err.length < 8000) err += d.toString('utf8')
  })
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code))
    child.once('error', () => resolve(-1))
  })
  return { pid: child.pid, kill: (s) => child.kill(s), exited, stderr: () => err }
}

export const xcodeMissing = (): HiveError => new HiveError('xcode_missing', 'The iOS Simulator needs Xcode: xcrun simctl is not available on this Mac. Install Xcode (and run it once), then try again.')

/** simctl said it has no such tool or developer dir: Xcode is missing or only the Command Line Tools are installed. */
function missingFromOutput(stderr: string): boolean {
  return /unable to find utility "simctl"|xcrun: error: (invalid active developer path|unable to find)|requires Xcode/i.test(stderr)
}

const LOG_MAX_LINES = 400
const LOG_MAX_CHARS = 64 * 1024
/** A recording stops by itself after this long. */
export const RECORD_MAX_MS = 10 * 60_000

interface Recording {
  udid: string
  file: string
  proc: SimRecorderProc
  startedAt: number
  timer: NodeJS.Timeout
  companyId: string
}

export class Simctl {
  private recordings = new Map<string, Recording>()
  constructor(
    private readonly o: { exec?: SimExec; spawn?: SimSpawn; now?: () => number } = {}
  ) {}

  private exec(args: readonly string[], timeoutMs?: number): Promise<{ code: number; stdout: string; stderr: string }> {
    return (this.o.exec ?? defaultSimExec)(args, { timeoutMs })
  }
  private now(): number {
    return this.o.now?.() ?? Date.now()
  }

  /** Runs simctl and throws a plain-words error on failure. */
  private async run(args: readonly string[], what: string, timeoutMs?: number): Promise<string> {
    const r = await this.exec(args, timeoutMs)
    if (r.code !== 0) {
      if (missingFromOutput(r.stderr)) throw xcodeMissing()
      const msg = (r.stderr || r.stdout).trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 400)
      throw new HiveError('bad_request', `${what} failed: ${msg || `simctl exited ${r.code}`}`)
    }
    return r.stdout
  }

  async list(o: { booted?: boolean } = {}): Promise<SimDevice[]> {
    const out = await this.run(['list', 'devices', '--json'], 'Listing simulators')
    let parsed: { devices?: Record<string, { udid: string; name: string; state: string; isAvailable?: boolean; deviceTypeIdentifier?: string }[]> }
    try {
      parsed = JSON.parse(out) as typeof parsed
    } catch {
      throw new HiveError('internal', 'simctl list gave no JSON')
    }
    const all: SimDevice[] = []
    for (const [runtime, devs] of Object.entries(parsed.devices ?? {})) {
      for (const d of devs ?? []) {
        all.push({
          udid: d.udid,
          name: d.name,
          runtime: runtimeName(runtime),
          state: d.state,
          available: d.isAvailable !== false,
          deviceType: d.deviceTypeIdentifier ? d.deviceTypeIdentifier.replace(/^com\.apple\.CoreSimulator\.SimDeviceType\./, '') : null
        })
      }
    }
    const shown = all.filter((d) => d.available && (!o.booted || d.state === 'Booted'))
    // booted first, then by runtime (newest first) and name
    return shown.sort((a, b) => Number(b.state === 'Booted') - Number(a.state === 'Booted') || b.runtime.localeCompare(a.runtime, undefined, { numeric: true }) || a.name.localeCompare(b.name))
  }

  /** A device by udid or exact name (case-insensitive; the newest runtime wins), or the booted one when none is named. */
  async resolve(device?: string | null): Promise<SimDevice> {
    const all = await this.list()
    const q = device?.trim()
    if (!q || q === 'booted') {
      const booted = all.filter((d) => d.state === 'Booted')
      if (!booted.length) throw new HiveError('bad_request', 'No simulator is booted. Boot one first: principia sim boot "<name>" (principia sim list shows them).')
      return booted[0]!
    }
    const byId = all.find((d) => d.udid.toLowerCase() === q.toLowerCase())
    if (byId) return byId
    const byName = all.filter((d) => d.name.toLowerCase() === q.toLowerCase())
    if (byName.length) return byName[0]!
    throw new HiveError('not_found', `No simulator "${q}". principia sim list shows them.`)
  }

  async boot(device: string): Promise<SimDevice> {
    const d = await this.resolve(device)
    if (d.state !== 'Booted') {
      const r = await this.exec(['boot', d.udid], 120_000)
      // booting one that is already booted is fine
      if (r.code !== 0 && !/current state: Booted/i.test(r.stderr)) {
        if (missingFromOutput(r.stderr)) throw xcodeMissing()
        throw new HiveError('bad_request', `Booting ${d.name} failed: ${r.stderr.trim().slice(0, 300)}`)
      }
    }
    return { ...d, state: 'Booted' }
  }

  async shutdown(device: string): Promise<{ shutdown: string[] }> {
    if (device.trim().toLowerCase() === 'all') {
      const booted = (await this.list({ booted: true })).map((d) => d.udid)
      await this.run(['shutdown', 'all'], 'Shutting the simulators down')
      return { shutdown: booted }
    }
    const d = await this.resolve(device)
    if (d.state === 'Booted') await this.run(['shutdown', d.udid], `Shutting ${d.name} down`)
    return { shutdown: [d.udid] }
  }

  async install(device: string | null, app: string): Promise<{ udid: string; app: string; bundleId: string | null }> {
    const abs = path.resolve(app)
    let st: fs.Stats
    try {
      st = fs.statSync(abs)
    } catch {
      throw new HiveError('not_found', `${app} does not exist.`)
    }
    if (!st.isDirectory() || !abs.endsWith('.app')) throw new HiveError('bad_request', `${app} is not a .app bundle (build the app for the simulator first: xcodebuild -sdk iphonesimulator).`)
    const d = await this.resolve(device)
    await this.run(['install', d.udid, abs], `Installing ${path.basename(abs)}`, 180_000)
    return { udid: d.udid, app: abs, bundleId: bundleIdOf(abs) }
  }

  async launch(device: string | null, bundleId: string, args: readonly string[] = []): Promise<{ udid: string; bundleId: string; pid: number | null }> {
    if (!/^[A-Za-z0-9.-]+$/.test(bundleId)) throw new HiveError('bad_request', 'A bundle id is letters, digits, dots and dashes (com.example.App).')
    const d = await this.resolve(device)
    const out = await this.run(['launch', d.udid, bundleId, ...args], `Launching ${bundleId}`)
    const pid = /:\s*(\d+)\s*$/.exec(out.trim())
    return { udid: d.udid, bundleId, pid: pid ? Number(pid[1]) : null }
  }

  async openUrl(device: string | null, url: string): Promise<{ udid: string; url: string }> {
    let u: URL
    try {
      u = new URL(url)
    } catch {
      throw new HiveError('bad_request', 'That is not a URL.')
    }
    if (/^(file|javascript|data):$/i.test(u.protocol)) throw new HiveError('forbidden', `${u.protocol} links are not opened in the simulator.`)
    const d = await this.resolve(device)
    await this.run(['openurl', d.udid, u.href], 'Opening the link')
    return { udid: d.udid, url: u.href }
  }

  /** A PNG of the device's screen, written to `file`. */
  async screenshot(device: string | null, file: string): Promise<{ udid: string; file: string }> {
    const d = await this.resolve(device)
    if (d.state !== 'Booted') throw new HiveError('bad_request', `${d.name} is not booted.`)
    await this.run(['io', d.udid, 'screenshot', '--type=png', file], 'The screenshot', 60_000)
    if (!fs.existsSync(file)) throw new HiveError('internal', 'simctl wrote no screenshot')
    return { udid: d.udid, file }
  }

  /** Starts a screen recording into `file` (one per device; it stops by itself after RECORD_MAX_MS). */
  async recordStart(device: string | null, file: string, companyId: string, onAutoStop?: (r: { udid: string; file: string }) => void): Promise<{ udid: string; file: string; maxSeconds: number }> {
    const d = await this.resolve(device)
    if (d.state !== 'Booted') throw new HiveError('bad_request', `${d.name} is not booted.`)
    if (this.recordings.has(d.udid)) throw new HiveError('conflict', `${d.name} is already recording: principia sim record stop`)
    const proc = (this.o.spawn ?? defaultSimSpawn)(['io', d.udid, 'recordVideo', '--codec=h264', '--force', file])
    const timer = setTimeout(() => {
      void this.recordStop(d.udid, companyId)
        .then((r) => onAutoStop?.({ udid: r.udid, file: r.file }))
        .catch(() => undefined)
    }, RECORD_MAX_MS)
    timer.unref?.()
    this.recordings.set(d.udid, { udid: d.udid, file, proc, startedAt: this.now(), timer, companyId })
    // a recorder that dies at once (no booted device, a bad path) is reported now, not at stop
    const early = await Promise.race([proc.exited.then((c) => ({ c })), new Promise<null>((r) => setTimeout(() => r(null), 400))])
    if (early) {
      clearTimeout(timer)
      this.recordings.delete(d.udid)
      throw new HiveError('bad_request', `Recording did not start: ${proc.stderr().trim().slice(0, 300) || `exit ${early.c}`}`)
    }
    return { udid: d.udid, file, maxSeconds: RECORD_MAX_MS / 1000 }
  }

  /** Stops a recording (the device's, or the only one of this business) and waits for the file. */
  async recordStop(device: string | null, companyId: string): Promise<{ udid: string; file: string; seconds: number }> {
    const mine = [...this.recordings.values()].filter((r) => r.companyId === companyId)
    let rec: Recording | undefined
    if (device && device !== 'booted') {
      const d = await this.resolve(device)
      rec = this.recordings.get(d.udid)
      if (rec && rec.companyId !== companyId) rec = undefined
    } else rec = mine.length === 1 ? mine[0] : undefined
    if (!rec) throw new HiveError(mine.length > 1 ? 'bad_request' : 'not_found', mine.length > 1 ? 'Several recordings run: name the device (--device)' : 'No recording runs for this business.')
    clearTimeout(rec.timer)
    this.recordings.delete(rec.udid)
    // simctl finishes the movie on SIGINT
    rec.proc.kill('SIGINT')
    const code = await Promise.race([rec.proc.exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 15_000))])
    if (code === 'timeout') rec.proc.kill('SIGKILL')
    if (!fs.existsSync(rec.file)) throw new HiveError('internal', `The recording was not written: ${rec.proc.stderr().trim().slice(0, 300)}`)
    return { udid: rec.udid, file: rec.file, seconds: Math.round((this.now() - rec.startedAt) / 1000) }
  }

  recordingsOf(companyId: string): { udid: string; startedAt: string }[] {
    return [...this.recordings.values()].filter((r) => r.companyId === companyId).map((r) => ({ udid: r.udid, startedAt: new Date(r.startedAt).toISOString() }))
  }

  /** The device's recent log (bounded): `log show --last <n>` inside the simulator. */
  async logs(device: string | null, o: { last?: string; predicate?: string; process?: string } = {}): Promise<{ udid: string; lines: string[]; truncated: boolean }> {
    const last = o.last?.trim() || '1m'
    if (!/^\d{1,4}[smhd]$/.test(last)) throw new HiveError('bad_request', '--last is a number and s, m, h or d (30s, 5m, 1h).')
    const d = await this.resolve(device)
    if (d.state !== 'Booted') throw new HiveError('bad_request', `${d.name} is not booted.`)
    const args = ['spawn', d.udid, 'log', 'show', '--last', last, '--style', 'compact']
    if (o.process) {
      if (!/^[A-Za-z0-9._ -]{1,80}$/.test(o.process)) throw new HiveError('bad_request', 'A process name is letters, digits, dots, dashes and spaces.')
      args.push('--predicate', `process == "${o.process}"`)
    } else if (o.predicate) {
      if (o.predicate.length > 500) throw new HiveError('bad_request', 'The predicate is too long.')
      args.push('--predicate', o.predicate)
    }
    const r = await this.exec(args, 60_000)
    if (r.code !== 0 && !r.stdout) {
      if (missingFromOutput(r.stderr)) throw xcodeMissing()
      throw new HiveError('bad_request', `Reading the log failed: ${r.stderr.trim().slice(0, 300)}`)
    }
    let lines = r.stdout.split('\n').filter((l) => l.trim() && !/^Timestamp\s/.test(l))
    let truncated = false
    if (lines.length > LOG_MAX_LINES) {
      lines = lines.slice(-LOG_MAX_LINES)
      truncated = true
    }
    while (lines.join('\n').length > LOG_MAX_CHARS && lines.length > 1) {
      lines = lines.slice(Math.ceil(lines.length / 4))
      truncated = true
    }
    return { udid: d.udid, lines, truncated }
  }

  /** Stops every recording (app quit). */
  stopAll(): void {
    for (const r of this.recordings.values()) {
      clearTimeout(r.timer)
      try {
        r.proc.kill('SIGINT')
      } catch {
        /* gone */
      }
    }
    this.recordings.clear()
  }
}

/** "com.apple.CoreSimulator.SimRuntime.iOS-26-2" -> "iOS 26.2" */
export function runtimeName(id: string): string {
  const m = /SimRuntime\.([A-Za-z]+)-(\d+)(?:-(\d+))?(?:-(\d+))?$/.exec(id)
  if (!m) return id
  return `${m[1]} ${[m[2], m[3], m[4]].filter(Boolean).join('.')}`
}

function bundleIdOf(app: string): string | null {
  try {
    const plist = fs.readFileSync(path.join(app, 'Info.plist'))
    // XML plists only (binary ones need plutil; the id is then null)
    const m = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist.toString('utf8'))
    return m ? m[1]! : null
  } catch {
    return null
  }
}

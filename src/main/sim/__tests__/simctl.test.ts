/** CLI-FIRST.md §12.5: the iOS Simulator through `xcrun simctl` (a fake exec here; nothing runs). */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runtimeName, Simctl, xcodeMissing, type SimExec, type SimRecorderProc } from '../simctl'

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-sim-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

const LIST = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [{ udid: 'OLD-1', name: 'iPhone 16', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16' }],
    'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [
      { udid: 'NEW-1', name: 'iPhone 17', state: 'Booted', isAvailable: true, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17' },
      { udid: 'NEW-2', name: 'iPad Air', state: 'Shutdown', isAvailable: true },
      { udid: 'GONE', name: 'Broken', state: 'Shutdown', isAvailable: false }
    ]
  }
})

function fake(over: Record<string, { code: number; stdout?: string; stderr?: string } | ((args: readonly string[]) => { code: number; stdout?: string; stderr?: string })> = {}): { exec: SimExec; seen: string[][] } {
  const seen: string[][] = []
  const exec: SimExec = async (args) => {
    seen.push([...args])
    const o = over[args[0]!]
    const r = typeof o === 'function' ? o(args) : o
    if (r) return { stdout: '', stderr: '', ...r }
    if (args[0] === 'list') return { code: 0, stdout: LIST, stderr: '' }
    if (args[0] === 'io' && args[2] === 'screenshot') {
      fs.writeFileSync(args[4]!, 'PNG')
      return { code: 0, stdout: 'Wrote screenshot', stderr: '' }
    }
    if (args[0] === 'launch') return { code: 0, stdout: `${args[2]}: 4242\n`, stderr: '' }
    if (args[0] === 'spawn') return { code: 0, stdout: 'Timestamp               Ty Process[PID:TID]\n2026-12-04 10:00:00.000 Df MyApp[1:2] hello\n2026-12-04 10:00:01.000 Df MyApp[1:2] world\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { exec, seen }
}

describe('Simctl', () => {
  it('lists available simulators, booted first then newest runtime', async () => {
    const s = new Simctl({ exec: fake().exec })
    const list = await s.list()
    expect(list.map((d) => d.udid)).toEqual(['NEW-1', 'NEW-2', 'OLD-1'])
    expect(list[0]).toEqual({ udid: 'NEW-1', name: 'iPhone 17', runtime: 'iOS 26.2', state: 'Booted', available: true, deviceType: 'iPhone-17' })
    expect((await s.list({ booted: true })).map((d) => d.udid)).toEqual(['NEW-1'])
    expect(runtimeName('com.apple.CoreSimulator.SimRuntime.watchOS-11-0')).toBe('watchOS 11.0')
  })

  it('says Xcode is missing in plain words (no xcrun, or only the Command Line Tools)', async () => {
    const noXcrun = new Simctl({ exec: async () => Promise.reject(xcodeMissing()) })
    await expect(noXcrun.list()).rejects.toMatchObject({ code: 'xcode_missing' })
    const clt = new Simctl({ exec: fake({ list: { code: 72, stderr: 'xcrun: error: unable to find utility "simctl", not a developer tool or in PATH' } }).exec })
    await expect(clt.list()).rejects.toMatchObject({ code: 'xcode_missing', message: expect.stringContaining('Install Xcode') })
  })

  it('resolves a device by name or udid, else the booted one; boot and shutdown', async () => {
    const f = fake()
    const s = new Simctl({ exec: f.exec })
    expect((await s.resolve('ipad air')).udid).toBe('NEW-2')
    expect((await s.resolve('OLD-1')).name).toBe('iPhone 16')
    expect((await s.resolve(null)).udid).toBe('NEW-1')
    await expect(s.resolve('Nokia')).rejects.toMatchObject({ code: 'not_found' })
    await s.boot('iPad Air')
    expect(f.seen).toContainEqual(['boot', 'NEW-2'])
    // already booted: no boot call
    f.seen.length = 0
    await s.boot('iPhone 17')
    expect(f.seen.some((a) => a[0] === 'boot')).toBe(false)
    expect(await s.shutdown('all')).toEqual({ shutdown: ['NEW-1'] })
    expect(f.seen).toContainEqual(['shutdown', 'all'])
  })

  it('needs a booted device for the booted default', async () => {
    const s = new Simctl({ exec: fake({ list: { code: 0, stdout: JSON.stringify({ devices: { 'x.iOS-26-2': [{ udid: 'A', name: 'A', state: 'Shutdown', isAvailable: true }] } }) } }).exec })
    await expect(s.resolve(null)).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('sim boot') })
  })

  it('installs only a .app, launches by bundle id, opens links but never file: or javascript:', async () => {
    const f = fake()
    const s = new Simctl({ exec: f.exec })
    const app = path.join(tmp, 'My.app')
    fs.mkdirSync(app)
    fs.writeFileSync(path.join(app, 'Info.plist'), '<plist><dict><key>CFBundleIdentifier</key>\n<string>com.acme.My</string></dict></plist>')
    expect(await s.install(null, app)).toEqual({ udid: 'NEW-1', app, bundleId: 'com.acme.My' })
    await expect(s.install(null, path.join(tmp, 'nope.app'))).rejects.toMatchObject({ code: 'not_found' })
    fs.writeFileSync(path.join(tmp, 'a.ipa'), 'x')
    await expect(s.install(null, path.join(tmp, 'a.ipa'))).rejects.toMatchObject({ code: 'bad_request' })
    expect(await s.launch(null, 'com.acme.My')).toEqual({ udid: 'NEW-1', bundleId: 'com.acme.My', pid: 4242 })
    await expect(s.launch(null, 'com.acme.My; rm -rf /')).rejects.toMatchObject({ code: 'bad_request' })
    expect(await s.openUrl(null, 'myapp://order/42')).toEqual({ udid: 'NEW-1', url: 'myapp://order/42' })
    await expect(s.openUrl(null, 'file:///etc/passwd')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(s.openUrl(null, 'javascript:alert(1)')).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('screenshots a booted device into the given file', async () => {
    const s = new Simctl({ exec: fake().exec })
    const file = path.join(tmp, 'shot.png')
    expect(await s.screenshot(null, file)).toEqual({ udid: 'NEW-1', file })
    expect(fs.readFileSync(file, 'utf8')).toBe('PNG')
    await expect(s.screenshot('iPad Air', path.join(tmp, 'x.png'))).rejects.toMatchObject({ message: expect.stringContaining('not booted') })
  })

  it('records one movie per device, stops with SIGINT and waits for the file; stop is the business\'s own', async () => {
    const procs: { args: readonly string[]; signals: string[] }[] = []
    const spawn = (args: readonly string[]): SimRecorderProc => {
      const p = { args, signals: [] as string[] }
      procs.push(p)
      let done: (c: number | null) => void = () => undefined
      const exited = new Promise<number | null>((r) => (done = r))
      return {
        pid: 1,
        kill: (sig) => {
          p.signals.push(sig)
          fs.writeFileSync(String(args[args.length - 1]), 'MP4')
          done(0)
          return true
        },
        exited,
        stderr: () => ''
      }
    }
    const s = new Simctl({ exec: fake().exec, spawn })
    const file = path.join(tmp, 'rec.mp4')
    const started = await s.recordStart(null, file, 'co_acme')
    expect(started).toMatchObject({ udid: 'NEW-1', file, maxSeconds: 600 })
    expect(procs[0]!.args).toEqual(['io', 'NEW-1', 'recordVideo', '--codec=h264', '--force', file])
    await expect(s.recordStart(null, path.join(tmp, 'b.mp4'), 'co_acme')).rejects.toMatchObject({ code: 'conflict' })
    expect(s.recordingsOf('co_acme')).toHaveLength(1)
    // another business cannot stop it
    await expect(s.recordStop(null, 'co_beta')).rejects.toMatchObject({ code: 'not_found' })
    const stopped = await s.recordStop(null, 'co_acme')
    expect(stopped).toMatchObject({ udid: 'NEW-1', file })
    expect(procs[0]!.signals).toEqual(['SIGINT'])
    expect(fs.readFileSync(file, 'utf8')).toBe('MP4')
    expect(s.recordingsOf('co_acme')).toEqual([])
  })

  it('a recorder that dies at once is reported at start', async () => {
    const spawn = (): SimRecorderProc => ({ kill: () => true, exited: Promise.resolve(1), stderr: () => 'No devices are booted.' })
    const s = new Simctl({ exec: fake().exec, spawn })
    await expect(s.recordStart(null, path.join(tmp, 'x.mp4'), 'co_acme')).rejects.toMatchObject({ message: expect.stringContaining('No devices are booted') })
    expect(s.recordingsOf('co_acme')).toEqual([])
  })

  it('logs: bounded, header dropped, process filter quoted safely, --last checked', async () => {
    const f = fake()
    const s = new Simctl({ exec: f.exec })
    const r = await s.logs(null, { last: '5m', process: 'MyApp' })
    expect(r.lines).toEqual(['2026-12-04 10:00:00.000 Df MyApp[1:2] hello', '2026-12-04 10:00:01.000 Df MyApp[1:2] world'])
    expect(f.seen.pop()).toEqual(['spawn', 'NEW-1', 'log', 'show', '--last', '5m', '--style', 'compact', '--predicate', 'process == "MyApp"'])
    await expect(s.logs(null, { process: 'x" OR 1' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(s.logs(null, { last: 'forever' })).rejects.toMatchObject({ code: 'bad_request' })
    const many = new Simctl({ exec: fake({ spawn: { code: 0, stdout: Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n') } }).exec })
    const cut = await many.logs(null)
    expect(cut.truncated).toBe(true)
    expect(cut.lines.length).toBeLessThanOrEqual(400)
    expect(cut.lines.at(-1)).toBe('line 999')
  })
})

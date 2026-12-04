/** CLI-FIRST.md §13.3 acceptance 4: principia serve and serve service install|status|uninstall (launchctl faked). */
import { describe, expect, it } from 'vitest'
import { appCommand, appEnv, isHeadless, parseLaunchctlPrint, plistPathFor, renderPlist, serviceLabel } from '../main/runtime/serve'
import { isLocalServe, runServe, type ServeIo } from './serve'
import { run } from './run'

function fakeIo(o: Partial<ServeIo> & { answering?: boolean } = {}) {
  const files = new Map<string, string>()
  const execs: string[][] = []
  const runs: { file: string; args: string[]; env: Record<string, string> }[] = []
  const detached: { file: string; args: string[] }[] = []
  const out: string[] = []
  const err: string[] = []
  let answering = o.answering ?? false
  const io: ServeIo = {
    env: { HIVE_USER_DATA: '/tmp/qa-data', ELECTRON_RUN_AS_NODE: '1', PRINCIPIA_TOKEN: 'pct_x', PATH: '/usr/bin' },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    execPath: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
    cliDir: '/repo/out/main',
    home: '/Users/test',
    uid: 501,
    userData: '/tmp/qa-data',
    ping: async () => (answering ? { running: true, pid: 77, headless: true } : null),
    run: async (file, args, env) => {
      runs.push({ file, args, env })
      return 0
    },
    spawnDetached: (file, args) => {
      detached.push({ file, args })
      answering = true
    },
    exec: async (file, args) => {
      execs.push([file, ...args])
      if (args[0] === 'print') return files.size ? { code: 0, stdout: '\tstate = running\n\tpid = 4242\n\tlast exit code = (never exited)\n', stderr: '' } : { code: 113, stdout: '', stderr: 'Could not find service' }
      return { code: 0, stdout: '', stderr: '' }
    },
    fs: { exists: (p) => files.has(p), write: (p, t) => void files.set(p, t), remove: (p) => void files.delete(p), mkdir: () => undefined },
    sleep: async () => undefined,
    ...o
  }
  return { io, files, execs, runs, detached, out, err }
}

describe('principia serve', () => {
  it('knows which argv it runs itself', () => {
    expect(isLocalServe(['serve'])).toBe(true)
    expect(isLocalServe(['serve', '--detach'])).toBe(true)
    expect(isLocalServe(['serve', 'service', 'install'])).toBe(true)
    expect(isLocalServe(['serve', 'restore', 'pause'])).toBe(false)
    expect(isLocalServe(['status'])).toBe(false)
  })

  it('starts the app headless with the app env (never node mode, never a session token)', async () => {
    const f = fakeIo()
    expect(await runServe(['serve'], f.io)).toBe(0)
    expect(f.runs[0]).toMatchObject({ file: f.io.execPath, args: ['/repo/out/main/index.js', '--headless'] })
    expect(f.runs[0]!.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(f.runs[0]!.env.PRINCIPIA_TOKEN).toBeUndefined()
    expect(f.runs[0]!.env.HIVE_USER_DATA).toBe('/tmp/qa-data')
  })

  it('--detach returns once it answers; a second serve says it already runs', async () => {
    const f = fakeIo()
    expect(await runServe(['serve', '--detach'], f.io)).toBe(0)
    expect(f.detached).toHaveLength(1)
    expect(f.out.join('\n')).toMatch(/running headless \(pid 77\)/)
    expect(await runServe(['serve'], f.io)).toBe(1)
    expect(f.err.join('\n')).toMatch(/already runs/)
  })

  it('refuses inside a Principia session', async () => {
    const f = fakeIo()
    f.io.env.HIVE_SPAWN_ID = 's_x'
    expect(await runServe(['serve', 'service', 'install'], f.io)).toBe(5)
    expect(f.files.size).toBe(0)
    expect(f.execs).toEqual([])
  })

  it('service install writes a plist labelled with the data folder hash and bootstraps it; status and uninstall', async () => {
    const f = fakeIo()
    const label = serviceLabel('/tmp/qa-data')
    expect(label).toMatch(/^ai\.vibiz\.principia\.[0-9a-f]{8}$/)
    expect(serviceLabel('/Users/x/Library/Application Support/Hive')).not.toBe(label)
    const plist = plistPathFor('/Users/test', label)
    expect(await runServe(['serve', 'service', 'install'], f.io)).toBe(0)
    const text = f.files.get(plist)!
    expect(text).toContain(`<string>${label}</string>`)
    expect(text).toContain('<string>--headless</string>')
    expect(text).toContain('<key>HIVE_USER_DATA</key>')
    expect(text).toContain('<string>/tmp/qa-data/logs/serve.log</string>')
    expect(f.execs).toEqual([
      ['launchctl', 'bootout', `gui/501/${label}`],
      ['launchctl', 'print', `gui/501/${label}`],
      ['launchctl', 'bootstrap', 'gui/501', plist]
    ])
    f.out.length = 0
    expect(await runServe(['serve', 'service', 'status', '--json'], f.io)).toBe(0)
    expect(JSON.parse(f.out.join('\n'))).toMatchObject({ label, installed: true, loaded: true, state: 'running', pid: 4242 })
    expect(await runServe(['serve', 'service', 'uninstall'], f.io)).toBe(0)
    expect(f.files.has(plist)).toBe(false)
    expect(f.execs.at(-1)).toEqual(['launchctl', 'bootout', `gui/501/${label}`])
    expect(await runServe(['serve', 'service', 'status'], f.io)).toBe(1)
  })

  it('the founder\'s own data folder gets no HIVE_USER_DATA in the plist', () => {
    const text = renderPlist({ label: 'ai.vibiz.principia.x', command: { file: '/Applications/Principia.app/Contents/MacOS/Principia', args: ['--headless'], packaged: true }, userData: null, logPath: '/l & <x>.log' })
    expect(text).not.toContain('HIVE_USER_DATA')
    expect(text).toContain('/l &amp; &lt;x&gt;.log')
    expect(text).toMatch(/<key>KeepAlive<\/key>\n {2}<dict>\n {4}<key>SuccessfulExit<\/key>\n {4}<false\/>/)
  })

  it('a packaged app starts its own binary; dev starts Electron with out/main/index.js', () => {
    expect(appCommand('/Applications/Principia.app/Contents/MacOS/Principia', '/Applications/Principia.app/Contents/Resources/app.asar/out/main')).toEqual({ file: '/Applications/Principia.app/Contents/MacOS/Principia', args: ['--headless'], packaged: true })
    expect(appCommand('/e/Electron', '/repo/out/main').args).toEqual(['/repo/out/main/index.js', '--headless'])
    expect(appEnv({ ELECTRON_RUN_AS_NODE: '1', PRINCIPIA_SOCKET: 's', HIVE_SPAWN_ID: 'x', HOME: '/h' })).toEqual({ HOME: '/h' })
    expect(isHeadless(['a', '--headless'], {})).toBe(true)
    expect(isHeadless(['a'], { PRINCIPIA_HEADLESS: '1' })).toBe(true)
    expect(isHeadless(['a'], {})).toBe(false)
    expect(parseLaunchctlPrint('x\n\tstate = waiting\n')).toEqual({ state: 'waiting', pid: null, lastExit: null })
  })

  it('run() hands serve to the CLI\'s own handler and lists it in help', async () => {
    const seen: string[][] = []
    const out: string[] = []
    const io = { env: {}, out: (s: string) => out.push(s), err: () => undefined, call: async () => { throw new Error('no socket') }, stream: async () => undefined, serve: async (a: readonly string[]) => (seen.push([...a]), 0) }
    expect(await run(['serve', 'service', 'status'], io)).toBe(0)
    expect(seen).toEqual([['serve', 'service', 'status']])
    await run(['--help'], io)
    expect(out.join('\n')).toMatch(/principia serve/)
  })
})

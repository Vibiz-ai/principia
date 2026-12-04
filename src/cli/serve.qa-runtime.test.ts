/**
 * QA of the runtime phase, pass 2 (CLI-FIRST.md §13.3), found by driving the built app with the real `principia` CLI on
 * a temp HIVE_USER_DATA. The bug found here was `it.fails` and is fixed (install waits for launchd's teardown).
 */
import { describe, expect, it } from 'vitest'
import { runServe, type ServeIo } from './serve'

/**
 * launchctl as it really behaves: `bootout` returns at once, but the job is torn down asynchronously; until it is gone
 * `print` still finds it and `bootstrap` of the same label fails with "Bootstrap failed: 5: Input/output error".
 */
function launchd(teardownCalls = 2) {
  let loaded = false
  let tearingDown = 0
  const files = new Map<string, string>()
  const calls: string[] = []
  let answering = false
  const tick = (): void => {
    if (tearingDown > 0 && --tearingDown === 0) loaded = false
  }
  const io: ServeIo = {
    env: { HIVE_USER_DATA: '/tmp/qa-data', PATH: '/usr/bin' },
    out: () => undefined,
    err: () => undefined,
    execPath: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
    cliDir: '/repo/out/main',
    home: '/Users/test',
    uid: 501,
    userData: '/tmp/qa-data',
    ping: async () => (answering ? { running: true, pid: 77, headless: true } : null),
    run: async () => 0,
    spawnDetached: () => undefined,
    exec: async (_file, args) => {
      calls.push(args.join(' '))
      const verb = args[0]
      if (verb === 'bootout') {
        if (!loaded) return { code: 3, stdout: '', stderr: 'Boot-out failed: 3: No such process' }
        answering = false
        tearingDown = teardownCalls
        return { code: 0, stdout: '', stderr: '' }
      }
      if (verb === 'print') {
        const there = loaded
        tick()
        return there ? { code: 0, stdout: '\tstate = running\n\tpid = 4242\n', stderr: '' } : { code: 113, stdout: '', stderr: 'Could not find service' }
      }
      if (verb === 'bootstrap') {
        if (loaded) {
          tick()
          return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
        }
        loaded = true
        answering = true
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    fs: { exists: (p) => files.has(p), write: (p, t) => void files.set(p, t), remove: (p) => void files.delete(p), mkdir: () => undefined },
    sleep: async () => undefined
  }
  return { io, calls, isLoaded: () => loaded }
}

describe('QA runtime phase pass 2 (§13.3): serve service', () => {
  // Repro (dev build, temp HIVE_USER_DATA): `principia serve service install` → running; run the same
  // `principia serve service install` again → "launchctl could not start the service: Bootstrap failed: 5:
  // Input/output error", exit 1, and `serve service status` → "installed" (not loaded), "does not answer". The
  // bootout stopped Principia and the immediate bootstrap raced launchd's asynchronous teardown: a reinstall (the
  // code says "a service installed before is replaced") leaves Principia down until someone installs again.
  it('installing again replaces the running service instead of failing and leaving Principia down', async () => {
    const l = launchd()
    expect(await runServe(['serve', 'service', 'install'], l.io)).toBe(0)
    expect(l.isLoaded()).toBe(true)
    expect(await runServe(['serve', 'service', 'install'], l.io)).toBe(0)
    expect(l.isLoaded()).toBe(true)
  })
})

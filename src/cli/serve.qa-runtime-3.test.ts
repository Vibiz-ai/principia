/**
 * QA of the runtime phase, pass 3 (CLI-FIRST.md §13.3), found by driving the built app with the real `principia` CLI on
 * a temp HIVE_USER_DATA. The open bug is `it.fails`: it passes while the bug is there and turns red once it is fixed.
 */
import { describe, expect, it } from 'vitest'
import { EXIT } from '../shared/commands/types'
import { runServe, type ServeIo } from './serve'

/**
 * launchctl with Principia already running for the data folder outside launchd (the window app, or `serve --detach`):
 * the job launchd starts hits the single-instance lock, quits with 0 at once, and KeepAlive (SuccessfulExit false)
 * never starts it again.
 */
function alreadyRunning() {
  let loaded = false
  const files = new Map<string, string>()
  const out: string[] = []
  const err: string[] = []
  const io: ServeIo = {
    env: { HIVE_USER_DATA: '/tmp/qa-data', PATH: '/usr/bin' },
    out: (s) => void out.push(s),
    err: (s) => void err.push(s),
    execPath: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
    cliDir: '/repo/out/main',
    home: '/Users/test',
    uid: 501,
    userData: '/tmp/qa-data',
    // the instance that is not the service answers all along
    ping: async () => ({ running: true, pid: 47052, headless: true }),
    run: async () => 0,
    spawnDetached: () => undefined,
    exec: async (_file, args) => {
      const verb = args[0]
      if (verb === 'bootout') return loaded ? ((loaded = false), { code: 0, stdout: '', stderr: '' }) : { code: 3, stdout: '', stderr: 'Boot-out failed: 3: No such process' }
      if (verb === 'bootstrap') {
        loaded = true
        return { code: 0, stdout: '', stderr: '' }
      }
      if (verb === 'print') return loaded ? { code: 0, stdout: '\tstate = not running\n\tlast exit code = 0\n', stderr: '' } : { code: 113, stdout: '', stderr: 'Could not find service' }
      return { code: 0, stdout: '', stderr: '' }
    },
    fs: { exists: (p) => files.has(p), write: (p, t) => void files.set(p, t), remove: (p) => void files.delete(p), mkdir: () => undefined },
    sleep: async () => undefined
  }
  return { io, out, err }
}

describe('QA runtime phase pass 3 (§13.3): serve service', () => {
  // Repro (dev build, temp HIVE_USER_DATA): `principia serve --detach` (or Principia open with its window), then
  // `principia serve service install` → exit 0, "Installed … It starts at login and again if it crashes."; `serve
  // service status --json` → `"state": "not running"`, `"lastExit": "0"`, `"answering": true` (pid of the --detach
  // instance). The service's own process hit the single-instance lock and quit with 0, so launchd never starts it again:
  // kill the running instance and nothing comes back (status: not running, not answering) until the next login or a
  // second install. The founder's usual case (the app is open when they install the service) ends unsupervised.
  it.fails('install does not report a supervised service while another Principia holds the data folder', async () => {
    const { io, out, err } = alreadyRunning()
    const code = await runServe(['serve', 'service', 'install'], io)
    const said = [...out, ...err].join('\n')
    // either it refuses (quit the running one first / --replace), or it at least does not claim a supervised service
    expect(code !== EXIT.ok || /already|not running|quit/i.test(said)).toBe(true)
  })
})

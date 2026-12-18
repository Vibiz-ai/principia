/**
 * principiad's daemon client across an upgrade handover, with two real daemon processes: the retiring one keeps
 * serving the agents it holds, the new one takes new spawns, and principiad sees and drives both.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DaemonClient as Conn, discoverDaemons, daemonSocketPath } from '@principia/daemon/client'
import { afterAll, describe, expect, it } from 'vitest'
import { PackagedDaemonClient } from '../src/daemon/packaged.ts'

const MAIN = join(createRequire(import.meta.url).resolve('@principia/daemon/client'), '..', 'main.ts')
const ENV = { PATH: '/usr/bin:/bin', HOME: '/tmp', TERM: 'xterm-256color', LANG: 'C' }
const started: ChildProcess[] = []
const pids: number[] = []
let runDir = ''

afterAll(() => {
  for (const pid of pids) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
  for (const c of started) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  if (runDir) rmSync(runDir, { recursive: true, force: true })
})

function startDaemon(dir: string): ChildProcess {
  const env = { ...process.env }
  delete env.PRINCIPIA_SYSTEMD_RUN
  const child = spawn(process.execPath, [MAIN, '--run-dir', dir], { env, stdio: 'ignore', detached: true })
  started.push(child)
  return child
}

async function until<T>(f: () => T | Promise<T>, what: string, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    const v = await f()
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('PackagedDaemonClient across a daemon handover', () => {
  it('spawns on the new daemon and keeps reading and writing the old one’s processes', async () => {
    runDir = mkdtempSync('/tmp/pdh-')
    const old = startDaemon(runDir)
    await until(() => discoverDaemons(runDir).some((d) => d.pid === old.pid), 'old daemon')
    const client = new PackagedDaemonClient({ runDir, socketPath: daemonSocketPath(runDir), clientName: 'test' })
    try {
      await until(() => client.connected(), 'client connected')
      const long = await client.request('spawn', { procId: 'long', file: '/bin/sh', args: [], cwd: '/tmp', env: { ...ENV, PS1: '$ ' } } as any)
      pids.push(long.pid)

      // an upgrade: the old daemon is told to retire, a new one starts
      const admin = await Conn.connect(daemonSocketPath(runDir), { client: 'admin' })
      await admin.request('retire', {})
      admin.close()
      const fresh = startDaemon(runDir)
      await until(() => discoverDaemons(runDir).some((d) => d.pid === fresh.pid && !d.retiring), 'new daemon')

      // the first spawn after the retire is refused by the old daemon and makes the client find the new one
      await client.request('spawn', { procId: 'x', file: '/bin/true', args: [], cwd: '/tmp', env: ENV } as any).catch(() => undefined)
      await until(() => client.hello()?.pid === fresh.pid, 'client moved to the new daemon')
      const n = await client.request('spawn', { procId: 'new', file: '/bin/sh', args: ['-c', 'sleep 5'], cwd: '/tmp', env: ENV } as any)
      pids.push(n.pid)

      const ids = (await client.request('list', {})).procs.map((p) => p.procId).sort()
      expect(ids).toEqual(expect.arrayContaining(['long', 'new']))
      // the new spawn really is on the new daemon
      const direct = await Conn.connect(discoverDaemons(runDir).find((d) => d.pid === fresh.pid)!.socket, { client: 'check' })
      expect(((await direct.request('list', {})) as any).procs.map((p: any) => p.procId)).toEqual(['new'])
      direct.close()

      // the old daemon's process still takes input and gives output through the same client
      client.cast('write', { procId: 'long', data: 'echo still-$((5+5))\n' })
      await until(async () => {
        const r = await client.request('read', { procId: 'long', from: 0, max: 65536 } as any)
        return r.data.includes('still-10')
      }, 'old daemon still serves')
      await client.request('signal', { procId: 'long', signal: 'SIGKILL', release: true } as any)
    } finally {
      client.close()
    }
  }, 20_000)
})

/**
 * The v1 importer as principiad uses it (import.plan, import.routine). Only useful where hive.db and v1 live (the
 * owner's Mac): on the VM, move routines with `principia-import move` on the Mac instead, which drives this server's
 * routine.* commands over its API (packages/importer/src/remote.ts).
 *
 * v1 is disabled through v1's own CLI launcher (PRINCIPIA_V1_CLI, default the path v1 writes on the Mac), never by
 * writing hive.db.
 */
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type CommandRunner, disableV1Schedule, moveRoutine, plan } from '@principia/importer'
import type { ImporterApi } from './plugins.ts'

export const DEFAULT_V1_CLI = join(homedir(), 'Library', 'Application Support', 'Hive', 'run', 'bin', 'principia')

export const execRunner: CommandRunner = (argv) =>
  new Promise((resolve) => {
    execFile(argv[0]!, argv.slice(1), { timeout: 60_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err ? err.message : '')) })
    })
  })

export function createImporter(o: { run?: CommandRunner; v1Bin?: string; now?: () => Date } = {}): ImporterApi {
  const run = o.run ?? execRunner
  const bin = o.v1Bin ?? process.env.PRINCIPIA_V1_CLI ?? DEFAULT_V1_CLI
  return {
    plan: (hiveDbPath) => plan(hiveDbPath, o.now ? { now: o.now() } : {}),
    move: (req, ports) =>
      moveRoutine(req, {
        ...ports,
        disableInV1: (id) => disableV1Schedule(id, run, { bin }),
        ...(o.now ? { now: o.now } : {}),
      }),
  }
}

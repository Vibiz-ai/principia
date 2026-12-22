#!/usr/bin/env node
/**
 * principia-import <hive.db> [--json] [--path-map FROM=TO]...
 *   Reads hive.db read-only and prints the plan summary, or the full plan JSON with --json. Writes nothing.
 *
 * principia-import move <hive.db> --schedule <v1 id> --project <v2 project id> --url <principiad URL> --token <device token>
 *                      [--v1-bin <v1 launcher>] [--path-map FROM=TO]...
 *   Moves one routine: created and enabled on that principiad, then disabled in v1 through v1's own CLI on this
 *   machine (default launcher ~/Library/Application Support/Hive/run/bin/principia). If v1 cannot be disabled the
 *   v2 routine is disabled again. Run it on the Mac where v1 runs.
 */
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { disableV1Schedule, moveOverrides, moveRoutine, type CommandRunner } from './move.ts'
import { buildImport, type PathMap } from './plan.ts'
import { remotePorts } from './remote.ts'
import { formatSummary } from './summary.ts'

const args = process.argv.slice(2)
const isMove = args[0] === 'move'
const rest = isMove ? args.slice(1) : args
const pathMap: PathMap[] = []
const opts: Record<string, string> = {}
let json = false
let db: string | undefined
for (let i = 0; i < rest.length; i++) {
  const a = rest[i]!
  if (a === '--json') json = true
  else if (a === '--path-map') {
    const [from, to] = (rest[++i] ?? '').split('=')
    if (!from || !to) {
      process.stderr.write('--path-map needs FROM=TO\n')
      process.exit(2)
    }
    pathMap.push({ from, to })
  } else if (a.startsWith('--')) opts[a.slice(2)] = rest[++i] ?? ''
  else if (!db) db = a
}

const usage = (): never => {
  process.stderr.write(
    'usage: principia-import <hive.db> [--json] [--path-map FROM=TO]\n' +
      '       principia-import move <hive.db> --schedule <v1 id> --project <project id> --url <principiad URL> --token <device token> [--v1-bin PATH]\n' +
      '              [--prompt TEXT | --prompt-file PATH] [--cron EXPR --tz ZONE] [--cli claude|codex] [--model NAME]\n' +
      '              (overrides: the reviewed values for fields the plan could not build; each clears that blocker)\n',
  )
  process.exit(2)
}

if (!db) usage()
if (!isMove) {
  const result = buildImport(db!, { pathMap })
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${formatSummary(result)}\n`)
} else {
  const url = opts.url ?? process.env.PRINCIPIA_URL
  const token = opts.token ?? process.env.PRINCIPIA_TOKEN
  if (!opts.schedule || !opts.project || !url || !token) usage()
  const run: CommandRunner = (argv) =>
    new Promise((resolve) => {
      execFile(argv[0]!, argv.slice(1), { timeout: 60_000 }, (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr || (err ? err.message : '')) }),
      )
    })
  const bin = opts['v1-bin'] ?? join(homedir(), 'Library', 'Application Support', 'Hive', 'run', 'bin', 'principia')
  try {
    const res = await moveRoutine(
      { hiveDbPath: db!, v1ScheduleId: opts.schedule!, projectId: opts.project!, planOptions: { pathMap }, overrides: moveOverrides(opts) },
      { ...remotePorts({ url: url!, token: token! }), disableInV1: (id) => disableV1Schedule(id, run, { bin }) },
    )
    process.stdout.write(json ? `${JSON.stringify(res, null, 2)}\n` : `moved: ${res.routine.name} -> ${res.routine.id} (enabled in v2, disabled in v1)\n`)
  } catch (e) {
    process.stderr.write(`move failed: ${(e as Error).message}\n`)
    process.exit(1)
  }
}

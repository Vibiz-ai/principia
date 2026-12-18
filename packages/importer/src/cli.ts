#!/usr/bin/env node
/**
 * principia-import <hive.db> [--json] [--path-map FROM=TO]...
 * Reads hive.db read-only and prints the plan summary, or the full plan JSON with --json. Writes nothing.
 */
import { buildImport, type PathMap } from './plan.ts'
import { formatSummary } from './summary.ts'

const args = process.argv.slice(2)
const pathMap: PathMap[] = []
let json = false
let db: string | undefined
for (let i = 0; i < args.length; i++) {
  const a = args[i]!
  if (a === '--json') json = true
  else if (a === '--path-map') {
    const [from, to] = (args[++i] ?? '').split('=')
    if (!from || !to) {
      process.stderr.write('--path-map needs FROM=TO\n')
      process.exit(2)
    }
    pathMap.push({ from, to })
  } else if (!db) db = a
}
if (!db) {
  process.stderr.write('usage: principia-import <hive.db> [--json] [--path-map FROM=TO]\n')
  process.exit(2)
}
const result = buildImport(db, { pathMap })
process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${formatSummary(result)}\n`)

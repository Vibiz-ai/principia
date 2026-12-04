#!/usr/bin/env node
/**
 * CLI-FIRST.md §10: writes resources/skills/principia/SKILL.md from the command registry
 * (src/shared/commands/skill.ts renderSkill), so the skill always matches the command schema it ships with.
 *   node scripts/gen-principia-skill.mjs          write it
 *   node scripts/gen-principia-skill.mjs --check  exit 1 when the file is stale (a vitest test checks the same)
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { rolldown } from 'rolldown'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.join(root, 'resources', 'skills', 'principia', 'SKILL.md')

const bundle = await rolldown({ input: path.join(root, 'src', 'shared', 'commands', 'skill.ts'), platform: 'node', logLevel: 'silent' })
const { output } = await bundle.generate({ format: 'esm' })
await bundle.close()
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-skill-'))
const file = path.join(tmp, 'skill.mjs')
fs.writeFileSync(file, output[0].code)
const { renderSkill } = await import(pathToFileURL(file).href)
fs.rmSync(tmp, { recursive: true, force: true })
const text = renderSkill()

if (process.argv.includes('--check')) {
  const cur = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : ''
  if (cur !== text) {
    console.error(`${path.relative(root, out)} is stale: run node scripts/gen-principia-skill.mjs`)
    process.exit(1)
  }
  console.log(`${path.relative(root, out)} is current`)
} else {
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, text)
  console.log(`wrote ${path.relative(root, out)}`)
}

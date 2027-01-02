#!/usr/bin/env node
// A stand-in for `claude` that is as slow as the real one: seconds pass before it writes your message down, and more
// before it answers. It keeps a transcript where Claude Code would. No model is called.
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const flag = (n) => argv[argv.indexOf(n) + 1]
const START_MS = 2500
const ANSWER_MS = 1000
const settings = JSON.parse(readFileSync(flag('--settings'), 'utf8'))
const session = flag('--session-id')
const dir = join(process.env.HOME, '.claude', 'projects', 'slow')
mkdirSync(dir, { recursive: true })
const transcript_path = join(dir, `${session}.jsonl`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const write = (role, content) => appendFileSync(transcript_path, `${JSON.stringify({ type: role, timestamp: new Date().toISOString(), message: { role, content } })}\n`)

function hook(event, payload = {}) {
  const command = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command
  if (!command) return Promise.resolve()
  return new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'ignore', 'ignore'] })
    p.on('close', resolve)
    p.stdin.end(JSON.stringify({ session_id: session, hook_event_name: event, cwd: process.cwd(), transcript_path, ...payload }))
  })
}

async function turn(text) {
  write('user', text)
  await hook('UserPromptSubmit', { prompt: text })
  await sleep(ANSWER_MS)
  write('assistant', [{ type: 'text', text: `Answer to: ${text.length} letters` }])
  await hook('Stop')
}

await sleep(START_MS)
await hook('SessionStart', { source: 'startup' })
await turn(argv.at(-1))
let buf = ''
process.stdin.setRawMode?.(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  buf += d.replace(/\u001b\[20[01]~/g, '')
  const i = buf.search(/[\r\n]/)
  if (i < 0) return
  const line = buf.slice(0, i).trim()
  buf = ''
  if (line) void sleep(START_MS).then(() => turn(line))
})

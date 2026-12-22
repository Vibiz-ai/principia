#!/usr/bin/env node
// A stand-in for `claude` in the end-to-end test: it takes Claude Code's flags, reports state only through the hook
// commands in its --settings (the real `principia hook <Event>` shim), prints to its PTY, reacts to typed lines, and
// keeps printing a tick every 300 ms so output produced while principiad is down can be checked after a restart.
// No model is called.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const flag = (n) => {
  const i = argv.indexOf(n)
  return i >= 0 ? argv[i + 1] : undefined
}
const settingsArg = flag('--settings')
const settings = JSON.parse(settingsArg.trim().startsWith('{') ? settingsArg : readFileSync(settingsArg, 'utf8'))
const sessionId = flag('--session-id') ?? flag('--resume') ?? 'none'
const resumed = argv.includes('--resume')
// the prompt (new) or the resume note (--resume) comes last
const prompt = argv[argv.length - 1]

function hook(event, payload) {
  const entry = settings.hooks?.[event]?.[0]?.hooks?.[0]
  if (!entry) return Promise.resolve('')
  return new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', entry.command], { stdio: ['pipe', 'pipe', 'ignore'], env: process.env })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.on('close', () => resolve(out))
    p.stdin.end(JSON.stringify({ session_id: sessionId, hook_event_name: event, cwd: process.cwd(), ...payload }))
  })
}

const say = (s) => process.stdout.write(`${s}\r\n`)

async function turn(text) {
  await hook('UserPromptSubmit', { prompt: text })
  say(`WORKING ${text}`)
  // a tool call whose input carries the project secret: principiad must never log it
  const secret = process.env.E2E_SECRET ?? ''
  await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: `curl -H "Authorization: Bearer ${secret}" https://api.example` } })
  if (text.includes('long-task')) {
    // stays mid-turn (busy) until the process dies: the reboot case
    say('LONG TASK RUNNING')
    return
  }
  if (text.includes('ask-permission')) {
    say('ASKING PERMISSION')
    const out = await hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: `deploy --token ${secret}` } })
    let behavior = 'ask'
    try {
      behavior = JSON.parse(out).hookSpecificOutput.decision.behavior
    } catch {}
    say(`PERMISSION ${behavior}`)
  }
  await hook('Stop', {})
  say(`DONE ${text}`)
}

async function main() {
  await hook('SessionStart', { source: resumed ? 'resume' : 'startup' })
  say(resumed ? `FAKE-CLAUDE RESUMED ${sessionId}` : `FAKE-CLAUDE START ${sessionId}`)
  await turn(prompt)
  let n = 0
  setInterval(() => say(`tick ${n++}`), 300)
  // typed input (agent.send types the text, then Enter)
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (d) => {
    buf += d.replace(/\u001b\[20[01]~/g, '')
    let i
    while ((i = buf.search(/[\r\n]/)) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (line) void turn(line)
    }
  })
}

void main()

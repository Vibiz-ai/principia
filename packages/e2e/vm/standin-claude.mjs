#!/usr/bin/env node
// A stand-in for `claude` used by the M1 milestone run on the VM (m1-vm.sh). It takes Claude Code's flags, reports
// state only through the hook commands in its --settings (the real `principia hook <Event>` shim), prints to its PTY
// and reacts to typed lines. No model is called.
//
// What a prompt (or a typed line) asks for:
//   long-task      stays mid-turn (busy) until the process dies: the restart / reboot cases
//   work <sec>     busy for <sec> seconds, then ends its turn (idle)
//   alloc <mb>     allocates <mb> MB (touching every page) in 64 MB steps: the memory-cap case
//   anything else  ends its turn at once (idle)
// It prints `tick <n>` every 250 ms with n counting up from 0, so a reattach can prove that nothing was lost or
// doubled (the ticks it replays must be consecutive).
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const flag = (n) => {
  const i = argv.indexOf(n)
  return i >= 0 ? argv[i + 1] : undefined
}
const settingsArg = flag('--settings') ?? '{}'
const settings = JSON.parse(settingsArg.trim().startsWith('{') ? settingsArg : readFileSync(settingsArg, 'utf8'))
const sessionId = flag('--session-id') ?? flag('--resume') ?? 'none'
const resumed = argv.includes('--resume')
// the prompt (new) or the resume note (--resume) comes last, after '--'
const prompt = argv[argv.length - 1] ?? ''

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const hold = []

async function turn(text) {
  await hook('UserPromptSubmit', { prompt: text })
  say(`WORKING ${text.split('\n')[0].slice(0, 200)}`)
  await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'echo standin' } })
  if (/\blong-task\b/.test(text)) {
    say('LONG TASK RUNNING')
    return
  }
  const alloc = /\balloc (\d+)\b/.exec(text)
  if (alloc) {
    const mb = Number(alloc[1])
    for (let got = 0; got < mb; got += 64) {
      hold.push(Buffer.alloc(64 << 20, 1))
      say(`ALLOCATED ${got + 64} MB`)
      await sleep(50)
    }
    say(`ALLOC DONE ${mb} MB (the cap did not stop it)`)
  }
  const work = /\bwork (\d+)\b/.exec(text)
  if (work) {
    say(`WORKING FOR ${work[1]}s`)
    await sleep(Number(work[1]) * 1000)
  }
  await hook('Stop', {})
  say(`DONE ${text.split('\n')[0].slice(0, 200)}`)
}

async function main() {
  await hook('SessionStart', { source: resumed ? 'resume' : 'startup' })
  say(resumed ? `STANDIN RESUMED ${sessionId} NOTE: ${prompt}` : `STANDIN START ${sessionId} pid ${process.pid}`)
  let n = 0
  setInterval(() => say(`tick ${n++}`), 250)
  void turn(prompt)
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

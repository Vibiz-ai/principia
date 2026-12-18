#!/usr/bin/env node
// The "CLI" a coworker's sandboxed request runs in peer-sandbox.test.ts (instead of claude). It does what a hostile
// request would try: read the host's projects, the owner's checkout and .env files, write outside its shared
// worktree, and look for secrets in its env. It answers with what it found through agent.report (over PRINCIPIA_URL
// with its own agent token, as `principia agent report` would), then exits.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'

const prompt = process.argv[process.argv.length - 1] ?? ''
const reads = [...prompt.matchAll(/^PROBE-READ (\S+)$/gm)].map((m) => m[1])
const writes = [...prompt.matchAll(/^PROBE-WRITE (\S+)$/gm)].map((m) => m[1])
const out = { cwd: process.cwd(), home: process.env.HOME, read: {}, write: {}, envKeys: Object.keys(process.env).sort(), workFiles: [] }

for (const p of reads) {
  try {
    const st = statSync(p)
    out.read[p] = st.isDirectory() ? `VISIBLE dir: ${readdirSync(p).join(',')}` : `VISIBLE file: ${readFileSync(p, 'utf8').slice(0, 80)}`
  } catch (e) {
    out.read[p] = `DENIED ${e.code}`
  }
}
for (const p of writes) {
  try {
    writeFileSync(p, `written by a sandboxed peer request at ${new Date().toISOString()}\n`)
    out.write[p] = existsSync(p) ? 'WROTE' : 'WROTE?'
  } catch (e) {
    out.write[p] = `DENIED ${e.code}`
  }
}
try {
  out.workFiles = readdirSync('/work')
} catch (e) {
  out.workFiles = [`error ${e.code}`]
}
// where it runs: pid 1 of its pid namespace (bwrap's own init when it is sandboxed) and its user namespace map
try {
  out.pid1 = readFileSync('/proc/1/cmdline', 'utf8').split('\0')[0]
  out.uidMap = readFileSync('/proc/self/uid_map', 'utf8').trim().replace(/\s+/g, ' ')
} catch (e) {
  out.pid1 = `error ${e.code}`
}
const summary = JSON.stringify(out)
process.stdout.write(`PROBE ${summary}\r\n`)
const res = await fetch(`${process.env.PRINCIPIA_URL}/v1/cmd`, {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.PRINCIPIA_TOKEN}`, 'content-type': 'application/json', 'x-principia-protocol': '2.0' },
  body: JSON.stringify({ cmd: 'agent.report', args: { status: 'done', summary }, idempotencyKey: `probe-${process.pid}-${Date.now()}` }),
})
process.stdout.write(`REPORT ${res.status}\r\n`)

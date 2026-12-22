#!/usr/bin/env node
/**
 * MANUAL smoke test, never run in CI (it spends a little real Claude usage): the real session daemon + the real
 * principiad on temp dirs and a temp port run the real `claude -p "reply with OK"` through the whole path
 * (CLI -> principiad -> daemon PTY -> claude -> `principia hook <Event>` -> principiad). Prints what it saw and stops
 * everything it started.
 *
 *   node packages/server/scripts/smoke-real-claude.ts [path to claude]
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKGS = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const claude = process.argv[2] ?? spawnSync('/bin/sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim()
if (!claude) throw new Error('claude not found on PATH')

const root = mkdtempSync(join(tmpdir(), 'psmoke-'))
const bin = join(root, 'bin')
const runDir = join(root, 'run')
const dataDir = join(root, 'data')
mkdirSync(bin)
mkdirSync(runDir, { mode: 0o700 })
writeFileSync(join(bin, 'principia'), `#!/bin/sh\nexec "${process.execPath}" --no-warnings "${join(PKGS, 'cli', 'src', 'main.ts')}" "$@"\n`)
// principiad starts claude with its own flags and the prompt last; -p makes it answer once and exit
writeFileSync(join(bin, 'claude-p'), `#!/bin/sh\nexec "${claude}" -p "$@"\n`)
chmodSync(join(bin, 'principia'), 0o755)
chmodSync(join(bin, 'claude-p'), 0o755)

const port = await new Promise<number>((r) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port
    s.close(() => r(p))
  })
})
const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PRINCIPIA_RUN_DIR: runDir }
const procs: ChildProcess[] = []
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const cli = (...a: string[]) => {
  const r = spawnSync(process.execPath, ['--no-warnings', join(PKGS, 'cli', 'src', 'main.ts'), ...a, '--json'], { env, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`principia ${a.join(' ')}: ${r.stdout}${r.stderr}`)
  return JSON.parse(r.stdout)
}

try {
  procs.push(spawn(process.execPath, ['--no-warnings', join(PKGS, 'daemon', 'src', 'main.ts'), '--run-dir', runDir], { env, stdio: 'ignore' }))
  while (!existsSync(join(runDir, 'daemon-v2.sock'))) await sleep(50)
  const log: string[] = []
  const srv = spawn(process.execPath, ['--no-warnings', join(PKGS, 'server', 'src', 'main.ts')], {
    env: { ...env, PRINCIPIA_DATA_DIR: dataDir, PRINCIPIA_PORT: String(port), PRINCIPIA_CLAUDE_BIN: join(bin, 'claude-p'), PRINCIPIA_HOOK_BIN: join(bin, 'principia'), PRINCIPIA_DISK_MAX_PCT: '100' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  srv.stdout!.on('data', (d) => log.push(String(d)))
  srv.stderr!.on('data', (d) => log.push(String(d)))
  procs.push(srv)
  while (!existsSync(join(runDir, 'principiad-v2.sock'))) await sleep(50)

  const repo = join(root, 'repo')
  mkdirSync(repo)
  for (const a of [['init', '-q', '-b', 'main'], ['-c', 'user.email=s@x', '-c', 'user.name=s', 'commit', '-q', '--allow-empty', '-m', 'init']]) spawnSync('git', a, { cwd: repo })
  const project = cli('project', 'add', '--args', JSON.stringify({ name: 'Smoke', path: repo }))
  const agent = cli('agent', 'launch', '--args', JSON.stringify({ projectId: project.id, prompt: 'reply with OK', worktree: 'main', name: 'smoke' }))
  console.log(`launched ${agent.id} (${agent.state}) running ${claude} -p`)
  const seen: string[] = [agent.state]
  let a = agent
  for (let i = 0; i < 240; i++) {
    a = cli('agent', 'get', '--args', JSON.stringify({ agentId: agent.id }))
    if (seen.at(-1) !== a.state) seen.push(a.state)
    if (a.state === 'done' || a.state === 'failed' || a.state === 'interrupted') break
    await sleep(500)
  }
  const termFile = readdirSync(join(dataDir, 'agents', agent.id)).find((f) => f.startsWith('term-'))
  const term = termFile ? readFileSync(join(dataDir, 'agents', agent.id, termFile), 'utf8') : ''
  const transcript = cli('agent', 'read', '--args', JSON.stringify({ agentId: agent.id, after: -1, limit: 50 }))
  const audit = spawnSync('sqlite3', ['-readonly', join(dataDir, 'principia.db'), "SELECT count(*) FROM events WHERE json_extract(body, '$.type') = 'agent.updated'"], { encoding: 'utf8' }).stdout.trim()
  console.log(JSON.stringify({ states: seen, final: { state: a.state, reason: a.stateReason, detail: a.stateDetail }, terminal: term.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trim().slice(0, 400), transcript: transcript.items.map((t: { role: string; text: string }) => `${t.role}: ${t.text}`.slice(0, 120)), agentUpdatedEvents: audit }, null, 2))
  const errors = log.join('').split('\n').filter((l) => /"level":"(error|warn)"/.test(l))
  if (errors.length) console.log('principiad warnings/errors:\n' + errors.join('\n'))
} finally {
  for (const p of procs.reverse()) p.kill('SIGTERM')
  await sleep(700)
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL')
  rmSync(root, { recursive: true, force: true })
}

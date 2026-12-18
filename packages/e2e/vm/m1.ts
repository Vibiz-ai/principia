#!/usr/bin/env node
/**
 * M1 milestone driver for the real VM (called by m1-vm.sh, one step per call). It drives the INSTALLED services
 * (principia-daemon@main + principiad as the owner's systemd user units) through the real `principia` CLI on the
 * unix socket and /v1/stream, with stand-in agents (standin-claude.mjs, set as PRINCIPIA_CLAUDE_BIN) that report
 * state only through `principia hook`. State between steps (and across the reboot) is kept in $M1_DIR/state.json.
 *
 * Steps: setup, a (3 workers), b (SIGKILL principiad), c-pre / c-post (reboot), d (memory cap), f (daemon handover).
 * Each step prints PASS/FAIL lines with evidence and exits non-zero on a failure.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DaemonClient, discoverDaemons } from '../../daemon/src/client.ts'
import { OWNER_TOKEN_NAME } from '../../protocol/src/api.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const WebSocket = createRequire(join(REPO, 'packages', 'server', 'package.json'))('ws') as typeof import('ws').default

const UID = process.getuid!()
const RUN_DIR = process.env.PRINCIPIA_RUN_DIR ?? `/run/user/${UID}/principia`
const SOCK = join(RUN_DIR, 'principiad-v2.sock')
const M1 = process.env.M1_DIR ?? join(homedir(), 'm1')
const STATE = join(M1, 'state.json')
const DATA = process.env.PRINCIPIA_DATA_DIR ?? join(homedir(), '.principia')
const PORT = Number(process.env.PRINCIPIA_PORT ?? 7433)

type State = { projectId?: string; repo?: string; workers?: string[]; bootId?: string; before?: Record<string, any>; [k: string]: unknown }
const load = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {})
const save = (s: State): void => writeFileSync(STATE, JSON.stringify(s, null, 2))

let failures = 0
const pass = (what: string, evidence = ''): void => console.log(`PASS ${what}${evidence ? ` -- ${evidence}` : ''}`)
const fail = (what: string, evidence = ''): void => {
  failures++
  console.log(`FAIL ${what}${evidence ? ` -- ${evidence}` : ''}`)
}
const check = (ok: boolean, what: string, evidence = ''): boolean => (ok ? pass(what, evidence) : fail(what, evidence), ok)
const info = (s: string): void => console.log(`  .. ${s}`)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until<T>(what: string, f: () => T | Promise<T>, ms = 30_000, every = 250): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  let last: unknown
  for (;;) {
    try {
      const v = await f()
      if (v) return v as NonNullable<T>
    } catch (e) {
      last = e
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`)
    await sleep(every)
  }
}

/** the real CLI, as the owner over principiad's unix socket */
function cli(...args: string[]): any {
  const r = spawnSync('principia', [...args, '--json'], { env: { ...process.env, PRINCIPIA_RUN_DIR: RUN_DIR }, encoding: 'utf8', timeout: 30_000 })
  if (r.status !== 0) throw new Error(`principia ${args.join(' ')} -> ${r.status}: ${r.stdout}${r.stderr}`)
  return JSON.parse(r.stdout)
}
const call = (cmd: string, args: unknown = {}): any => cli(...cmd.split('.'), '--args', JSON.stringify(args))
const agent = (agentId: string): any => call('agent.get', { agentId })
const sh = (cmd: string): string => execFileSync('/bin/sh', ['-c', cmd], { encoding: 'utf8' }).trim()
const shTry = (cmd: string): string => {
  try {
    return sh(cmd)
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? '').trim()
  }
}

async function health(): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${PORT}/v1/health`)).ok
  } catch {
    return false
  }
}

/** /v1/stream on the unix socket: events and terminal output */
class Stream {
  ws: InstanceType<typeof WebSocket>
  events: any[] = []
  term = new Map<string, { starts: number[]; data: string }>()
  ready: Promise<void>
  constructor(topics: string[] = ['agent']) {
    this.ws = new WebSocket(`ws+unix:${SOCK}:/v1/stream`)
    this.ready = new Promise((resolve, reject) => {
      this.ws.on('error', reject)
      this.ws.on('message', (raw) => {
        const m = JSON.parse(String(raw))
        if (m.t === 'hello') {
          this.send({ t: 'sub', topics })
          resolve()
        } else if (m.t === 'event') this.events.push(m.event.body)
        else if (m.t === 'term.data') {
          const t = this.term.get(m.agentId) ?? { starts: [], data: '' }
          t.starts.push(m.start)
          t.data += m.data
          this.term.set(m.agentId, t)
        }
      })
    })
    // the owner's stream on the socket says hello with the owner token principiad writes next to it
    const token = readFileSync(join(RUN_DIR, OWNER_TOKEN_NAME), 'utf8').trim()
    this.ws.on('open', () => this.send({ t: 'hello', protocol: '2.0', token }))
  }
  send(m: unknown): void {
    this.ws.send(JSON.stringify(m))
  }
  attach(agentId: string, from = 0): void {
    this.term.set(agentId, { starts: [], data: '' })
    this.send({ t: 'term.attach', agentId, from })
  }
  text(agentId: string): string {
    return this.term.get(agentId)?.data ?? ''
  }
  states(agentId: string): string[] {
    const out: string[] = []
    for (const e of this.events) if (e.type === 'agent.updated' && e.agent.id === agentId && out.at(-1) !== e.agent.state) out.push(e.agent.state)
    return out
  }
  close(): void {
    this.ws.terminate()
  }
}

/** the ticks of one process's output: consecutive from 0, once each */
function ticks(text: string): number[] {
  // (the PTY turns the stand-in's \r\n into \r\r\n)
  return [...text.matchAll(/tick (\d+)\r*\n/g)].map((m) => Number(m[1]))
}
function consecutive(t: number[]): boolean {
  if (!t.length || t[0] !== 0) return false
  for (let i = 1; i < t.length; i++) if (t[i] !== t[i - 1]! + 1) return false
  return true
}

async function daemonProbe(socket = join(RUN_DIR, 'daemon-v2.sock')) {
  const c = await DaemonClient.connect(socket, { client: 'm1 probe', role: 'probe', timeoutMs: 3000 })
  try {
    return await c.request('status', {})
  } finally {
    c.close()
  }
}

// ---------------------------------------------------------------------------------------------------------------

async function setup(): Promise<void> {
  mkdirSync(M1, { recursive: true })
  // a previous run's stand-ins end first
  for (const a of call('agent.list', {}).items) {
    if (/^m1-/.test(a.name) && a.procId) {
      call('agent.stop', { agentId: a.id })
      info(`stopped ${a.name} (${a.id}) from an earlier run`)
    }
  }
  const s: State = {}
  const repo = join(M1, `project-${Date.now()}`)
  mkdirSync(repo, { recursive: true })
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 'm1@example.com')
  g('config', 'user.name', 'm1')
  writeFileSync(join(repo, 'README.md'), '# M1 test project\n')
  writeFileSync(join(repo, '.gitignore'), '.env\n')
  // a decoy secret file in the main checkout (the sandbox step proves it is unreachable)
  writeFileSync(join(repo, '.env'), 'M1_DECOY_SECRET=decoy-in-main-checkout\n', { mode: 0o600 })
  g('add', 'README.md', '.gitignore')
  g('commit', '-q', '-m', 'init')
  const p = call('project.add', { name: `M1 ${new Date().toISOString().slice(0, 16)}`, path: repo })
  call('project.env.set', { projectId: p.id, key: 'M1_PROJECT_SECRET', value: 'm1-secret-value-never-logged' })
  s.projectId = p.id
  s.repo = repo
  save(s)
  pass('setup: test project added', `${p.id} at ${repo}`)
}

async function stepA(): Promise<void> {
  const s = load()
  const st = new Stream(['agent'])
  await st.ready
  const ids: string[] = []
  for (const n of [1, 2, 3]) {
    const a = call('agent.launch', { projectId: s.projectId, prompt: 'work 3', name: `m1-w${n}`, worktree: 'new', limits: { memoryMaxMb: 1024 } })
    ids.push(a.id)
    st.attach(a.id)
  }
  s.workers = ids
  save(s)
  // all three run at the same time in the daemon
  const live = await until('3 live procs', async () => {
    const d = await daemonProbe()
    const procIds = ids.map((id) => agent(id).procId)
    const l = d.procs.filter((p) => procIds.includes(p.procId) && p.live)
    return l.length === 3 ? l : null
  })
  check(live.length === 3, 'a: 3 workers run concurrently in the daemon', live.map((p) => `${p.procId} pid ${p.pid}`).join(', '))
  const wts = call('worktree.list', { projectId: s.projectId }).items
  const mine = ids.map((id) => agent(id).worktreeId)
  const used = wts.filter((w: any) => mine.includes(w.id))
  check(new Set(mine).size === 3 && used.length === 3 && new Set(used.map((w: any) => w.port)).size === 3, 'a: 3 distinct worktrees, each with its own port', used.map((w: any) => `${w.branch ?? w.id}:${w.port}`).join(', '))
  for (const id of ids) {
    await until(`${id} idle on the stream`, () => st.states(id).at(-1) === 'idle', 30_000)
    const seq = st.states(id)
    check(seq.includes('busy') && seq.at(-1) === 'idle', `a: ${agent(id).name} reported its states over /v1/stream`, seq.join(' -> '))
    const wt = used.find((w: any) => w.id === agent(id).worktreeId)
    check(st.text(id).includes('STANDIN START'), `a: ${agent(id).name} terminal streamed`, `worktree ${wt?.path}`)
  }
  // each one has its own scope with the memory cap
  const scopes = shTry(`systemctl --user list-units --type=scope --no-legend 'principia-*' | awk '{print $1}'`)
  for (const id of ids) {
    const procId = agent(id).procId
    const unit = scopes.split('\n').find((u) => u.includes(procId))
    const max = unit ? shTry(`systemctl --user show ${unit} -p MemoryMax --value`) : ''
    check(!!unit && max === String(1024 * 1024 * 1024), `a: ${agent(id).name} runs in its own capped scope`, `${unit} MemoryMax=${max}`)
  }
  st.close()
}

async function stepB(): Promise<void> {
  const s = load()
  const ids = s.workers!
  const st = new Stream(['agent'])
  await st.ready
  for (const id of ids) call('agent.send', { agentId: id, text: 'long-task please' })
  await until('all busy', () => ids.every((id) => agent(id).state === 'busy'))
  const before = Object.fromEntries(ids.map((id) => [id, agent(id)]))
  st.close()
  const pid0 = sh('systemctl --user show principiad -p MainPID --value')
  sh('systemctl --user kill -s SIGKILL principiad')
  info(`SIGKILLed principiad pid ${pid0}`)
  // while it is down (systemd restarts it after RestartSec=2) the daemon still runs all three
  const d = await daemonProbe()
  const procIds = ids.map((id) => before[id].procId)
  check(procIds.every((p) => d.procs.find((x) => x.procId === p)?.live), 'b: PTYs alive in the daemon while principiad is dead', procIds.join(', '))
  await sleep(1500)
  await until('principiad back', health, 60_000)
  const pid1 = sh('systemctl --user show principiad -p MainPID --value')
  check(pid1 !== pid0 && pid1 !== '0', 'b: systemd restarted principiad', `pid ${pid0} -> ${pid1}, NRestarts=${sh('systemctl --user show principiad -p NRestarts --value')}`)
  const st2 = new Stream(['agent'])
  await st2.ready
  for (const id of ids) {
    const a = await until(`${id} back`, () => {
      const x = agent(id)
      return x.procId === before[id].procId ? x : null
    })
    check(a.state === 'busy', `b: ${a.name} kept its process and state`, `${a.procId} state ${a.state}`)
    st2.attach(id, 0)
  }
  await sleep(1500)
  for (const id of ids) {
    const text = st2.text(id)
    const t = ticks(text)
    const starts = (text.match(/STANDIN START/g) ?? []).length
    check(starts === 1 && t.length > 8 && consecutive(t) && text.includes('LONG TASK RUNNING'), `b: ${agent(id).name} reattached with full replay, nothing lost or doubled`, `first chunk at ${st2.term.get(id)?.starts[0]}, ticks 0..${t.at(-1)} consecutive (${t.length}), START x${starts}`)
    // principiad's own log on disk covers the downtime too
    const log = readFileSync(join(DATA, 'agents', id, `term-g1.log`), 'utf8')
    const lt = ticks(log)
    check(consecutive(lt) && lt.length >= t.length - 8, `b: ${agent(id).name} principiad's terminal log has no gap and no double`, `log ticks 0..${lt.at(-1)} (${lt.length})`)
  }
  // still drivable after the restart: typed on the terminal through principiad (agent.send would queue it until
  // the busy turn ends)
  st2.send({ t: 'term.input', agentId: ids[2]!, data: 'finish now\r' })
  await until('reply after restart', () => st2.text(ids[2]!).includes('DONE finish now'))
  await until('w3 idle', () => agent(ids[2]!).state === 'idle')
  pass('b: typed input reaches the PTY after the restart', `${agent(ids[2]!).name} answered and is idle`)
  st2.close()
}

async function stepCPre(): Promise<void> {
  const s = load()
  const ids = s.workers!
  // w1, w2 mid-task (busy); w3 idle
  for (const id of ids.slice(0, 2)) if (agent(id).state !== 'busy') call('agent.send', { agentId: id, text: 'long-task please' })
  await until('w1 w2 busy, w3 idle', () => agent(ids[0]!).state === 'busy' && agent(ids[1]!).state === 'busy' && agent(ids[2]!).state === 'idle')
  s.before = Object.fromEntries(ids.map((id) => [id, agent(id)]))
  s.bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  save(s)
  for (const id of ids) info(`${s.before[id].name}: ${s.before[id].state} proc ${s.before[id].procId} session ${s.before[id].sessionId}`)
  pass('c-pre: w1 and w2 are mid-task, w3 is idle; ready for the reboot', `boot ${s.bootId}`)
}

async function stepCPost(): Promise<void> {
  const s = load()
  const ids = s.workers!
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  check(boot !== s.bootId, 'c: the machine rebooted', `boot ${s.bootId} -> ${boot}, up ${sh('uptime -p')}`)
  await until('principiad up after boot', health, 180_000, 1000)
  const units = sh('systemctl --user is-active principia-daemon@main principiad').split('\n')
  check(units.every((u) => u === 'active'), 'c: both services came back by themselves after boot', `principia-daemon@main=${units[0]} principiad=${units[1]}`)
  const st = new Stream(['agent'])
  await st.ready
  for (const id of ids.slice(0, 2)) {
    const b = s.before![id]
    const a = await until(`${b.name} resumed`, () => {
      const x = agent(id)
      return x.procId && x.procId !== b.procId ? x : null
    }, 60_000)
    st.attach(id, 0)
    const text = await until(`${b.name} resume output`, () => (st.text(id).includes('STANDIN RESUMED') ? st.text(id) : null), 30_000)
    const note = /NOTE: ([^\r\n]*)/.exec(text)?.[1] ?? ''
    check(text.includes(`STANDIN RESUMED ${b.sessionId}`) && /reboot/.test(note), `c: ${b.name} (mid-task) was resumed with --resume ${b.sessionId} and the restart note`, `proc ${b.procId} -> ${a.procId}; note: "${note.slice(0, 120)}"`)
    await until(`${b.name} idle after resume`, () => agent(id).state === 'idle', 30_000)
    pass(`c: ${b.name} finished its resumed turn`, `state ${agent(id).state}`)
  }
  const w3 = agent(ids[2]!)
  check(w3.state === 'interrupted' && w3.stateReason === 'reboot' && !w3.procId, 'c: w3 (idle at the reboot) is marked interrupted/reboot and not resumed', `state ${w3.state} reason ${w3.stateReason} detail "${w3.stateDetail}"`)
  st.close()
}

async function stepD(): Promise<void> {
  const s = load()
  const ids = s.workers!
  const others = ids.slice(0, 2)
  for (const id of others) call('agent.send', { agentId: id, text: 'long-task please' })
  await until('others busy', () => others.every((id) => agent(id).state === 'busy'))
  const st = new Stream(['agent'])
  await st.ready
  for (const id of others) st.attach(id, 0)
  const hog = call('agent.launch', { projectId: s.projectId, prompt: 'alloc 1024', name: 'm1-hog', worktree: 'new', limits: { memoryMaxMb: 256 } })
  st.attach(hog.id, 0)
  s.hog = hog.id
  save(s)
  const a = await until('hog failed', () => {
    const x = agent(hog.id)
    return x.state === 'failed' ? x : null
  }, 60_000)
  const allocated = [...st.text(hog.id).matchAll(/ALLOCATED (\d+) MB/g)].map((m) => Number(m[1])).at(-1)
  check(a.stateReason === 'memory_cap', 'd: the hog died at its 256 MB cap with exit reason memory_cap', `state ${a.state}/${a.stateReason}: "${a.stateDetail}" (last printed: allocated ${allocated} MB of 1024)`)
  // the daemon saw the scope's oom kill (ExitInfo.oom) and principiad turned it into failed/memory_cap (above)
  const exitLine = await until('daemon exit line', () => shTry(`journalctl --user -u 'principia-daemon@*' --since "-3min" --no-pager -o cat | grep 'daemon: exited' | grep '${hog.id}-g1' | tail -1`), 10_000)
  check(/"oom":true/.test(exitLine), 'd: the daemon reported the exit as oom', exitLine)
  const scopeLine = shTry(`journalctl --user --since "-3min" --no-pager -o cat | grep 'principia-${hog.id}-g1' | grep -iE 'oom' | tail -2`)
  info(`systemd: ${scopeLine.replace(/\n/g, ' | ')}`)
  const kern = shTry(`journalctl -k --since "-3min" --no-pager -o cat 2>/dev/null | grep -iE 'oom|killed process' | tail -2`)
  if (kern) info(`kernel: ${kern.replace(/\n/g, ' | ').slice(0, 400)}`)
  const before = Object.fromEntries(others.map((id) => [id, ticks(st.text(id)).at(-1) ?? -1]))
  await sleep(1500)
  for (const id of others) {
    const x = agent(id)
    const t = ticks(st.text(id)).at(-1) ?? -1
    check(x.state === 'busy' && t > before[id]!, `d: ${x.name} kept running`, `state ${x.state}, tick ${before[id]} -> ${t}`)
  }
  st.close()
}

async function stepF(): Promise<void> {
  const s = load()
  const ids = s.workers!.slice(0, 2)
  const buildB = process.env.M1_BUILD_B!
  for (const id of ids) if (agent(id).state !== 'busy') call('agent.send', { agentId: id, text: 'long-task please' })
  await until('workers busy', () => ids.every((id) => agent(id).state === 'busy'))
  const old = await daemonProbe()
  info(`current daemon pid ${old.pid} (${old.procs.filter((p) => p.live).length} live procs)`)
  // the second build: its own checkout, started the way its unit would start it (ExecStartPre --retire-current)
  const env = `PRINCIPIA_RUN_DIR=${RUN_DIR}`
  sh(`${env} node ${buildB}/packages/daemon/src/main.ts --run-dir ${RUN_DIR} --retire-current`)
  sh(`systemd-run --user --unit=principia-daemon-m1b --description='Principia session daemon (m1 build b)' -p UMask=0077 --setenv=${env} --setenv=PATH="$PATH" node ${buildB}/packages/daemon/src/main.ts --run-dir ${RUN_DIR}`)
  const found = await until('two daemons', () => {
    const d = discoverDaemons(RUN_DIR)
    return d.length === 2 && !d[0]!.retiring && d[1]!.retiring ? d : null
  })
  const fresh = found[0]!
  const retired = found[1]!
  check(retired.pid === old.pid && fresh.pid !== old.pid, 'f: the old daemon retired, the new build answers on the main socket', `old pid ${retired.pid} (retiring, ${retired.socket}), new pid ${fresh.pid} (${fresh.socket})`)
  // old processes stay alive and reachable through principiad
  const st = new Stream(['agent'])
  await st.ready
  for (const id of ids) st.attach(id, 0)
  st.send({ t: 'term.input', agentId: ids[0]!, data: 'ping-after-handover\r' })
  await until('old agent answers', () => st.text(ids[0]!).includes('DONE ping-after-handover'), 20_000)
  pass('f: an agent on the retired daemon is still reachable through principiad', `${agent(ids[0]!).name} answered (proc ${agent(ids[0]!).procId})`)
  // new spawns go to the new daemon
  const n = call('agent.launch', { projectId: s.projectId, prompt: 'long-task new build', name: 'm1-newbuild', worktree: 'new' })
  s.newbuild = n.id
  save(s)
  const procId = await until('new agent proc', () => agent(n.id).procId)
  const onNew = await daemonProbe(join(RUN_DIR, 'daemon-v2.sock'))
  const onOld = await daemonProbe(retired.socket)
  // first try, once: not a failed launch plus a retry, and not a second (resumed) process next to the first
  await sleep(1000)
  const same = call('agent.list', { projectId: s.projectId }).items.filter((a: any) => a.name === 'm1-newbuild')
  check(same.length === 1 && procId === `${n.id}-g1` && agent(n.id).procId === procId, 'f: the launch during the handover spawned exactly once', `${same.length} agent(s) named m1-newbuild, proc ${agent(n.id).procId}`)
  check(onNew.pid === fresh.pid && onNew.procs.some((p) => p.procId === procId) && !onOld.procs.some((p) => p.procId === procId), 'f: a new spawn went to the new daemon', `${procId} on pid ${onNew.pid}; old pid ${onOld.pid} holds ${onOld.procs.filter((p) => p.live).map((p) => p.procId).join(', ')}`)
  // the old daemon exits after its last process ends
  for (const p of onOld.procs.filter((p) => p.live)) {
    const owner = call('agent.list', {}).items.find((a: any) => a.procId === p.procId)
    if (owner) call('agent.stop', { agentId: owner.id })
  }
  await until('old daemon gone', () => {
    try {
      process.kill(retired.pid, 0)
      return false
    } catch {
      return true
    }
  }, 30_000)
  const unit = sh('systemctl --user show principia-daemon@main -p ActiveState -p Result -p ExecMainStatus --value').split('\n').join(' ')
  pass('f: the old daemon exited after its last process ended', `pid ${retired.pid} gone; principia-daemon@main: ${unit}`)
  check(agent(n.id).state === 'busy' && !!agent(n.id).procId, 'f: the new build keeps running its agent', `${agent(n.id).name} ${agent(n.id).state}`)
  st.close()
}

/** hand the daemon role back to the installed unit (it retires build b, which exits once its agents end) */
async function stepFRestore(): Promise<void> {
  const s = load()
  sh('systemctl --user start principia-daemon@main')
  await until('main daemon primary', () => {
    const d = discoverDaemons(RUN_DIR)
    return d.length >= 1 && !d[0]!.retiring ? d : null
  })
  if (s.newbuild) {
    try {
      call('agent.stop', { agentId: s.newbuild as string })
    } catch {}
  }
  await until('build b gone', () => sh('systemctl --user is-active principia-daemon-m1b || true') !== 'active', 30_000)
  const st = await daemonProbe()
  check(sh('systemctl --user is-active principia-daemon@main') === 'active', 'f: handed back to principia-daemon@main; build b exited after its agent', `main daemon pid ${st.pid}`)
}

const steps: Record<string, () => Promise<void>> = { setup, a: stepA, b: stepB, 'c-pre': stepCPre, 'c-post': stepCPost, d: stepD, f: stepF, 'f-restore': stepFRestore }
const step = process.argv[2] ?? ''
const fn = steps[step]
if (!fn) {
  console.error(`usage: m1.ts <${Object.keys(steps).join('|')}>`)
  process.exit(2)
}
fn()
  .catch((e) => fail(`${step}: ${String(e instanceof Error ? e.message : e)}`))
  .finally(() => process.exit(failures ? 1 : 0))

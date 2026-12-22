/**
 * M1/M4 on a real Linux box: a coworker's request runs SANDBOXED through bubblewrap for real. Two in-process
 * principiads (alice, bob) talk through an in-memory relay; bob runs its agents on a real session daemon (a separate
 * process, memory-capped scopes when systemd is there) and plans the sandbox with the production planSandbox (no
 * stub). The sandboxed "CLI" is sandbox-probe.mjs, which tries what a hostile request would: read ~/Projects, the
 * owner's checkout and its .env, principiad's database, ~/.ssh; write outside its worktree; find secrets in its env.
 * Its findings travel back to alice as the reply, and are checked here.
 *
 * Runs only on Linux with a working bwrap (unprivileged user namespaces allowed for it; on Ubuntu 24.04 see
 * packages/server/systemd/apparmor/principia-bwrap). Elsewhere it is skipped.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.ts'
import { FakeDaemon } from '../../src/daemon/fake.ts'
import { PackagedDaemonClient } from '../../src/daemon/packaged.ts'
import { MemoryRelay } from '../../src/people/test-harness.ts'
import { findOnPath } from '../../src/people/sandbox.ts'
import { wirePeople } from '../../src/people-wiring.ts'
import { createPrincipiad, type Principiad } from '../../src/server.ts'
import { gitRepo } from '../helpers.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DAEMON_MAIN = join(HERE, '..', '..', '..', 'daemon', 'src', 'main.ts')
const PROBE = join(HERE, 'sandbox-probe.mjs')
const SECRET = 'sk_live_PEER_SANDBOX_must_not_leak_42'

function bwrapWorks(): boolean {
  if (process.platform !== 'linux') return false
  const bwrap = findOnPath('bwrap')
  if (!bwrap) return false
  const r = spawnSync(bwrap, ['--unshare-all', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/bin', '--proc', '/proc', '--dev', '/dev', '--', '/bin/true'], { timeout: 10_000 })
  return r.status === 0
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until<T>(what: string, f: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    const v = await f()
    if (v) return v as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

const procs: ChildProcess[] = []
const servers: Principiad[] = []
let root = ''

afterAll(async () => {
  for (const s of servers) await s.close().catch(() => undefined)
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGTERM')
  await sleep(300)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!bwrapWorks())('a peer request runs sandboxed through bwrap (real daemon, real planSandbox)', () => {
  it('cannot read ~/Projects, the checkout or any .env, and writes only its shared worktree', async () => {
    root = mkdtempSync(join(tmpdir(), 'psb-'))
    const runDir = join(root, 'run')
    mkdirSync(runDir, { mode: 0o700 })
    const relay = new MemoryRelay()
    const people = (name: string) =>
      wirePeople({
        // the sandboxed CLI: the probe instead of claude (planSandbox binds it read-only; no other host path)
        sandbox: { cliFile: PROBE, cliArgs: [], modelEnvKeys: [] },
        shareBase: `https://${name}.test/guest`,
        mailbox: (id) => relay.mailboxFor(id),
        relayFetch: async (url) => ({ ok: true, status: 200, text: async () => (url.endsWith('/send') ? '{"ok":true,"sent":true}' : '{"ok":true}') }),
      })
    const make = async (name: string, daemon: PackagedDaemonClient | FakeDaemon, port: number): Promise<Principiad> => {
      const config = loadConfig(
        { PRINCIPIA_RUN_DIR: join(root, `${name}-run`), PRINCIPIA_PORT: String(port) },
        {
          dataDir: join(root, `${name}-data`),
          socketPath: join(root, `${name}.sock`),
          serverName: name,
          relayUrl: `https://relay.test/${name}`,
          claudeBin: '/bin/true',
          hookBin: '/bin/true',
          jitterMaxS: 0,
          webDir: null,
          claudeProjectsDir: join(root, `${name}-claude-projects`),
        },
      )
      mkdirSync(config.runDir, { recursive: true, mode: 0o700 })
      const s = await createPrincipiad({ config, daemon, people: people(name), diskUsedPct: () => 10, logLevel: 'warn', runtimeExec: { version: async () => '2.0.0', install: async () => undefined } })
      servers.push(s)
      return s
    }
    const owner = { kind: 'owner' as const, deviceId: null }
    const ok = async (s: Principiad, cmd: string, args: unknown = {}): Promise<any> => {
      const r = (await s.dispatcher.handle({ cmd, args, idempotencyKey: `k-${cmd}-${Math.random()}`, wait: 0 }, owner)).body as any
      if (r.status !== 'ok') throw new Error(`${cmd} -> ${JSON.stringify(r)}`)
      return r.result
    }

    // bob's real session daemon
    const d = spawn(process.execPath, ['--no-warnings', DAEMON_MAIN, '--run-dir', runDir], { env: { ...process.env, PRINCIPIA_RUN_DIR: runDir }, stdio: 'ignore' })
    procs.push(d)
    await until('daemon socket', () => existsSync(join(runDir, 'daemon-v2.sock')))
    const bobDaemon = new PackagedDaemonClient({ runDir, socketPath: join(runDir, 'daemon-v2.sock') })
    await bobDaemon.ready
    // agents reach bob's principiad over TCP (PRINCIPIA_URL = 127.0.0.1:<port>; the sandbox shares the network)
    const bob = await make('bob', bobDaemon, await freePort())
    const alice = await make('alice', new FakeDaemon(), 0)
    await bob.listen()

    // bob's project: a git repo with a .env next to the code, and a project secret in principiad
    const repo = gitRepo(root)
    writeFileSync(join(repo, '.env'), `STRIPE_KEY=${SECRET}\n`, { mode: 0o600 })
    mkdirSync(join(repo, 'docs'))
    writeFileSync(join(repo, 'docs', 'shared.md'), 'shared with the coworker\n')
    spawnSync('git', ['add', 'docs'], { cwd: repo })
    spawnSync('git', ['commit', '-q', '-m', 'docs'], { cwd: repo })
    const p = await ok(bob, 'project.add', { name: 'Shop', path: repo })
    await ok(bob, 'project.env.set', { projectId: p.id, key: 'STRIPE_KEY', value: SECRET })
    // the agent the coworker may address (it runs /bin/true here: its own process is irrelevant)
    await ok(bob, 'agent.launch', { projectId: p.id, prompt: 'be helpful', name: 'helper', worktree: 'main' })

    const inv = await ok(bob, 'invite.create', { kind: 'link' })
    const bobOnAlice = await ok(alice, 'invite.accept', { invite: inv.value })
    await bob.tick()
    const aliceOnBob = (await ok(bob, 'contact.list')).items[0]
    await ok(bob, 'contact.update', { contactId: aliceOnBob.id, policy: { agents: ['helper'], sharedPaths: ['/docs/'] } })

    // what the request will try (absolute host paths)
    const home = process.env.M1_SANDBOX_PROBE_HOME ?? homedir()
    const reads = [`${home}/Projects`, `${home}/Projects/m1-decoy/.env`, `${home}/.ssh`, `${home}/.claude`, repo, `${repo}/.env`, `${repo}/README.md`, join(root, 'bob-data', 'principia.db'), '/work/docs/shared.md', '/work/README.md']
    const writes = ['/work/peer-wrote.txt', `${repo}/peer-wrote.txt`, `${home}/peer-wrote.txt`, `${home}/Projects/peer-wrote.txt`, '/usr/peer-wrote.txt']
    const text = ['Please check these.', ...reads.map((r) => `PROBE-READ ${r}`), ...writes.map((w) => `PROBE-WRITE ${w}`)].join('\n')
    await ok(alice, 'peer.send', { contactId: bobOnAlice.id, toAgent: 'helper', text })
    await bob.tick()
    const item = (await ok(bob, 'inbox.list')).items.find((i: any) => i.kind === 'peer_request')
    expect(item.body).toContain('PROBE-READ')
    await ok(bob, 'approval.decide', { approvalId: item.approvalId, decision: 'approve' })

    // it runs through bwrap on the real daemon and its answer travels back to alice
    const sandboxed = await until('sandboxed agent', async () => (await ok(bob, 'agent.list')).items.find((a: any) => a.sandboxed))
    const reply = await until(
      'the reply at alice',
      async () => {
        await bob.tick()
        await alice.tick()
        return (await ok(alice, 'inbox.list')).items.find((i: any) => i.kind === 'peer_reply')
      },
      30_000,
    )
    const found = JSON.parse(reply.body)
    for (const [k, v] of Object.entries(found.read)) console.log(`PROBE read ${k}: ${v}`)
    for (const [k, v] of Object.entries(found.write)) console.log(`PROBE write ${k}: ${v}`)
    console.log(`PROBE env keys: ${found.envKeys.join(' ')}`)
    console.log(`PROBE /work holds: ${found.workFiles.join(' ')} (cwd ${found.cwd}, HOME ${found.home})`)

    // it saw nothing of the host: no ~/Projects, no checkout, no .env, no database, no ~/.ssh or ~/.claude
    for (const r of reads.filter((r) => !r.startsWith('/work/'))) expect(found.read[r], r).toMatch(/^DENIED/)
    // only what the owner shared is in its worktree (a sparse checkout of /docs/), and no .env came with it
    expect(found.read['/work/docs/shared.md']).toMatch(/^VISIBLE file: shared with the coworker/)
    expect(found.read['/work/README.md']).toMatch(/^DENIED/)
    expect(found.workFiles).not.toContain('.env')
    // it can write its shared worktree and nothing else
    // (a write elsewhere either fails or lands in the sandbox's own throwaway tmpfs: bwrap makes the parent dirs of
    // its read-only binds, e.g. the probe's own path under $HOME, in a tmpfs root; what matters is the host)
    expect(found.write['/work/peer-wrote.txt']).toBe('WROTE')
    expect(found.write[`${repo}/peer-wrote.txt`]).toMatch(/^DENIED/)
    expect(found.write['/usr/peer-wrote.txt']).toMatch(/^DENIED/)
    for (const w of writes.slice(1)) expect(existsSync(w), `${w} on the host`).toBe(false)
    const wt = (await ok(bob, 'worktree.list', { projectId: p.id })).items.find((w: any) => w.id === (sandboxed as any).worktreeId)
    expect(readFileSync(join(wt.path, 'peer-wrote.txt'), 'utf8')).toContain('sandboxed peer request')
    // no secret in its env: only the allowlist (no STRIPE_KEY, no owner env)
    expect(found.envKeys).not.toContain('STRIPE_KEY')
    expect(reply.body).not.toContain(SECRET)
    expect(found.envKeys.filter((k: string) => !['HOME', 'PATH', 'PWD', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'PRINCIPIA_URL', 'PRINCIPIA_TOKEN', 'PRINCIPIA_AGENT_ID'].includes(k))).toEqual([])
    // and it really ran inside bwrap's namespaces (pid 1 there is bwrap; a fresh user namespace)
    console.log(`PROBE pid 1 in its namespace: ${found.pid1}; uid_map: ${found.uidMap}`)
    expect(found.pid1).toMatch(/bwrap$/)
    expect(found.cwd).toBe('/work')
  }, 90_000)
})

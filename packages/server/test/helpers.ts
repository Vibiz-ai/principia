import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign, createPublicKey } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { presenceSigningString, type CmdResponse } from '@principia/protocol'
import type { Caller } from '../src/auth.ts'
import { loadConfig, type Config } from '../src/config.ts'
import { FakeDaemon } from '../src/daemon/fake.ts'
import { createPrincipiad, type Principiad, type PrincipiadOptions } from '../src/server.ts'

export const OWNER: Caller = { kind: 'owner', deviceId: null }

export class FakeClock {
  t: number
  constructor(iso = '2026-12-18T08:00:00.000Z') {
    this.t = Date.parse(iso)
  }
  now = (): number => this.t
  set(iso: string): void {
    this.t = Date.parse(iso)
  }
  advance(ms: number): void {
    this.t += ms
  }
}

export interface Harness {
  srv: Principiad
  daemon: FakeDaemon
  clock: FakeClock
  dir: string
  logs: string[]
  disk: { pct: number }
  config: Config
  call(cmd: string, args?: unknown, o?: { caller?: Caller; key?: string | null; wait?: number }): Promise<CmdResponse>
  ok<T = any>(cmd: string, args?: unknown, o?: { caller?: Caller; key?: string | null }): Promise<T>
  restart(): Promise<void>
  close(): Promise<void>
}

let keyN = 0
export const key = (): string => `k-${Date.now()}-${keyN++}`

export async function harness(o: Omit<Partial<PrincipiadOptions>, 'config' | 'daemon' | 'clock'> & { config?: Partial<Config>; daemon?: FakeDaemon; clock?: FakeClock; dir?: string } = {}): Promise<Harness> {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'prn-'))
  const daemon = o.daemon ?? new FakeDaemon()
  const clock = o.clock ?? new FakeClock()
  const logs: string[] = []
  const disk = { pct: 10 }
  const { config: overrides, daemon: _d, clock: _c, dir: _dir, ...rest } = o
  const config = loadConfig({}, { dataDir: dir, port: 0, socketPath: join(dir, 'p.sock'), runDir: dir, webDir: null, jitterMaxS: 0, hookBin: 'principia', claudeProjectsDir: join(dir, 'claude-projects'), codexHome: join(dir, 'codex'), ...overrides })
  const make = () =>
    createPrincipiad({
      config,
      daemon,
      clock,
      rng: () => 0.5,
      diskUsedPct: () => disk.pct,
      logWrite: (l) => logs.push(l),
      runtimeExec: { version: async () => '2.0.0', install: async () => undefined },
      ...rest,
    })
  const h: Harness = {
    srv: await make(),
    daemon,
    clock,
    dir,
    logs,
    disk,
    config,
    async call(cmd, args = {}, c = {}) {
      const k = c.key === undefined ? key() : c.key
      const a = await h.srv.dispatcher.handle({ cmd, args, ...(k ? { idempotencyKey: k } : {}), wait: c.wait ?? 0 }, c.caller ?? OWNER)
      return a.body
    },
    async ok(cmd, args = {}, c = {}) {
      const r = await h.call(cmd, args, c)
      if (r.status !== 'ok') throw new Error(`${cmd} -> ${JSON.stringify(r)}`)
      return r.result as any
    },
    async restart() {
      await h.srv.close()
      daemon.up = true
      h.srv = await make()
    },
    async close() {
      await h.srv.close()
      if (!o.dir) rmSync(dir, { recursive: true, force: true })
    },
  }
  return h
}

/** a plain folder project */
export async function project(h: Harness, name = 'Demo'): Promise<any> {
  const path = join(h.dir, `proj-${name.toLowerCase().replace(/\W/g, '')}-${keyN++}`)
  mkdirSync(path, { recursive: true })
  return h.ok('project.add', { name, path })
}

/** a git repo with one commit */
export function gitRepo(dir: string): string {
  const path = join(dir, `repo-${keyN++}`)
  mkdirSync(path, { recursive: true })
  const g = (...a: string[]) => execFileSync('git', a, { cwd: path, stdio: 'pipe' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 't@example.com')
  g('config', 'user.name', 't')
  writeFileSync(join(path, 'README.md'), '# r\n')
  g('add', '.')
  g('commit', '-q', '-m', 'init')
  return path
}

/** a paired phone with its signing key, and a presence proof maker */
export async function pairPhone(h: Harness, platform: 'ios' | 'android' | 'web' | 'cli' = 'ios'): Promise<{ deviceId: string; token: string; prove: (approvalId: string, d?: 'approve' | 'deny') => any }> {
  const start = await h.ok('device.pair.start', { name: 'phone' })
  const signKp = generateKeyPairSync('ed25519')
  const boxKp = generateKeyPairSync('x25519')
  const raw = (k: ReturnType<typeof createPublicKey>) => {
    const der = k.export({ format: 'der', type: 'spki' })
    return der.subarray(der.length - 32).toString('base64url')
  }
  const res = await h.ok(
    'device.pair.complete',
    { pairingId: start.pairingId, secret: start.qr.secret, name: platform === 'ios' ? 'iPhone' : platform, platform, signPublicKey: raw(signKp.publicKey), boxPublicKey: raw(boxKp.publicKey) },
    { caller: { kind: 'public' } },
  )
  return {
    deviceId: res.device.id,
    token: res.token,
    prove: (approvalId, d = 'approve') => {
      const at = new Date(h.clock.now()).toISOString()
      return { deviceId: res.device.id, at, signature: sign(null, Buffer.from(presenceSigningString(approvalId, d, at)), signKp.privateKey).toString('base64url') }
    },
  }
}

/** posts a hook as the agent (straight to the supervisor) */
export async function hook(h: Harness, agentId: string, payload: Record<string, unknown>): Promise<any> {
  const a = h.srv.services.agents.get(agentId)
  return h.srv.services.agents.hook({ agentId, source: 'claude', payload: { session_id: a.sessionId ?? 's', ...payload } as any }, a)
}

export const agentCaller = (h: Harness, agentId: string): Caller => ({ kind: 'agent', agent: h.srv.services.agents.get(agentId) })

export const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 5))

/** where Claude Code would keep this agent's session transcript (the only path a hook may report) */
export function transcriptFile(h: Harness, agentId: string): string {
  const a = h.srv.services.agents.get(agentId)
  const dir = join(h.config.claudeProjectsDir, '-work-proj')
  mkdirSync(dir, { recursive: true })
  return join(dir, `${a.sessionId}.jsonl`)
}

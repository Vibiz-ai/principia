/**
 * The agent CLIs: the installed version, the pinned one and the previous pin (for rollback). Pinning installs that
 * exact version globally with npm; rollback reinstalls the previous pin. The login state follows the queue: a
 * detected login-expired means logged out until the queue resumes.
 */
import { execFile } from 'node:child_process'
import { type AgentCli, PrincipiaError, type RuntimeInfo } from '@principia/protocol'
import type { Core } from './core.ts'
import type { Queue } from './queue.ts'

export interface RuntimeExec {
  /** the installed version of a CLI binary, or null */
  version(bin: string): Promise<string | null>
  /** install exactly this version (npm i -g <pkg>@<version>) */
  install(pkg: string, version: string): Promise<void>
}

const PACKAGES: Record<AgentCli, string> = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' }

function run(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new PrincipiaError('unavailable', `${file} ${args[0] ?? ''} failed: ${String(stderr || err.message).trim().slice(0, 1000)}`))
      else resolve(String(stdout))
    })
  })
}

export const systemRuntimeExec: RuntimeExec = {
  async version(bin) {
    try {
      const out = await run(bin, ['--version'], 15_000)
      return /\d+\.\d+\.\d+[^\s]*/.exec(out)?.[0] ?? null
    } catch {
      return null
    }
  },
  async install(pkg, version) {
    await run('npm', ['install', '-g', `${pkg}@${version}`], 10 * 60_000)
  },
}

export class Runtimes {
  private readonly core: Core
  private readonly queue: Queue
  private readonly exec: RuntimeExec
  constructor(core: Core, queue: Queue, exec: RuntimeExec) {
    this.core = core
    this.queue = queue
    this.exec = exec
  }

  private bin(cli: AgentCli): string {
    return cli === 'claude' ? this.core.config.claudeBin : this.core.config.codexBin
  }

  private stored(cli: AgentCli): { pinned: string | null; previous: string | null } {
    const r = this.core.db.get<{ pinned: string | null; previous: string | null }>('SELECT pinned, previous FROM runtimes WHERE cli = :cli', { cli })
    return { pinned: r?.pinned ?? null, previous: r?.previous ?? null }
  }

  async info(cli: AgentCli): Promise<RuntimeInfo> {
    const s = this.stored(cli)
    const q = this.queue.status()
    return { cli, pinned: s.pinned, installed: await this.exec.version(this.bin(cli)), previous: s.previous, loggedIn: !(q.paused && q.reason === 'login_expired') }
  }

  async list(): Promise<RuntimeInfo[]> {
    return Promise.all((['claude', 'codex'] as const).map((c) => this.info(c)))
  }

  async pin(cli: AgentCli, version: string): Promise<RuntimeInfo> {
    const s = this.stored(cli)
    if (s.pinned === version) return this.info(cli)
    await this.exec.install(PACKAGES[cli], version)
    const previous = s.pinned ?? (await this.exec.version(this.bin(cli)))
    this.core.db.run('INSERT INTO runtimes(cli, pinned, previous) VALUES (:cli, :v, :prev) ON CONFLICT(cli) DO UPDATE SET pinned = :v, previous = :prev', {
      cli,
      v: version,
      prev: previous === version ? null : previous,
    })
    return this.info(cli)
  }

  async rollback(cli: AgentCli): Promise<RuntimeInfo> {
    const s = this.stored(cli)
    if (!s.previous) throw new PrincipiaError('conflict', `no earlier ${cli} version to roll back to`)
    await this.exec.install(PACKAGES[cli], s.previous)
    this.core.db.run('UPDATE runtimes SET pinned = :prev, previous = :cur WHERE cli = :cli', { cli, prev: s.previous, cur: s.pinned })
    return this.info(cli)
  }
}

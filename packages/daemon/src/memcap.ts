/**
 * Per-agent memory caps. On Linux with a user systemd, every spawn runs as
 * `systemd-run --user --scope --unit <u> -p MemoryMax=<n>M -p MemorySwapMax=0 -- <file> <args…>`: systemd-run puts
 * itself into a fresh scope cgroup and execs the command (same pid), so the kernel's OOM killer only ever sees that
 * one agent's processes and one runaway agent dies alone. After the process exits, the scope's `Result` says whether
 * systemd saw an oom kill (it watches the cgroup's memory.events oom_kill counter): `ExitInfo.oom`.
 * Where systemd-run is missing or cannot make user scopes, spawns run plain and the daemon says so (no 'memory-cap'
 * feature in its hello, `ProcInfo.scope` null, a warning in its log).
 */
import { execFile } from 'node:child_process'

export interface MemoryCapTools {
  systemdRun: string
  systemctl: string
}

export interface MemoryCap {
  readonly available: boolean
  /** why it is not available (or how it is done) */
  readonly reason: string
  /** the command line that runs `file args` inside a capped scope named `unit` */
  wrap(unit: string, memoryMaxMb: number, file: string, args: readonly string[]): { file: string; args: string[] }
  /** after the scope's main process exited: wait for the scope to end (stopping what is left in it), read its Result */
  settle(unit: string): Promise<{ oom: boolean }>
  /** stop a scope and everything in it (orphan reaping) */
  stop(unit: string): Promise<void>
}

export const NO_MEMORY_CAP = (reason: string): MemoryCap => ({
  available: false,
  reason,
  wrap: (_u, _m, file, args) => ({ file, args: [...args] }),
  settle: async () => ({ oom: false }),
  stop: async () => undefined,
})

/** A systemd unit name for an agent process: `principia-<procId>-<rand>.scope` (procId is [A-Za-z0-9_-]). */
export function scopeUnitName(procId: string, rand: string): string {
  return `principia-${procId}-${rand}.scope`
}

function run(file: string, args: string[], timeoutMs = 5000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : -1) : 0
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

export function parseShow(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return out
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export function systemdMemoryCap(tools: MemoryCapTools, o: { settleMs?: number; pollMs?: number } = {}): MemoryCap {
  const settleMs = o.settleMs ?? 3000
  const pollMs = o.pollMs ?? 100
  const show = async (unit: string): Promise<Record<string, string>> => {
    const r = await run(tools.systemctl, ['--user', 'show', unit, '-p', 'ActiveState', '-p', 'Result'])
    return r.code === 0 ? parseShow(r.stdout) : {}
  }
  return {
    available: true,
    reason: 'systemd-run --user --scope',
    wrap: (unit, mb, file, args) => ({
      file: tools.systemdRun,
      args: ['--user', '--scope', '--quiet', '--unit', unit, '-p', `MemoryMax=${mb}M`, '-p', 'MemorySwapMax=0', '--', file, ...args],
    }),
    async settle(unit) {
      const deadline = Date.now() + settleMs
      let stopped = false
      for (;;) {
        const s = await show(unit)
        const state = s.ActiveState ?? 'inactive'
        if (state !== 'active' && state !== 'activating' && state !== 'deactivating') {
          const oom = s.Result === 'oom-kill'
          // a failed scope stays loaded until reset (no --collect: that would forget the Result before we read it)
          if (state === 'failed') await run(tools.systemctl, ['--user', 'reset-failed', unit])
          return { oom }
        }
        if (Date.now() >= deadline) {
          if (stopped) return { oom: s.Result === 'oom-kill' }
          // the main process is gone but children (MCP servers, a dev server) keep the scope alive: end them
          stopped = true
          await run(tools.systemctl, ['--user', 'stop', unit], 15_000)
          continue
        }
        await sleep(pollMs)
      }
    },
    async stop(unit) {
      await run(tools.systemctl, ['--user', 'stop', unit], 15_000)
      await run(tools.systemctl, ['--user', 'reset-failed', unit])
    },
  }
}

/**
 * Finds out whether capped scopes work here by making one: `systemd-run --user --scope -p MemoryMax=64M -- true`.
 * Off Linux it is not tried unless tools are given (tests use a fake systemd-run).
 */
export async function detectMemoryCap(o: { platform?: NodeJS.Platform; tools?: Partial<MemoryCapTools>; settleMs?: number } = {}): Promise<MemoryCap> {
  const platform = o.platform ?? process.platform
  if (platform !== 'linux' && !o.tools?.systemdRun) return NO_MEMORY_CAP(`no memory caps on ${platform} (systemd scopes are Linux only)`)
  const tools: MemoryCapTools = { systemdRun: o.tools?.systemdRun ?? 'systemd-run', systemctl: o.tools?.systemctl ?? 'systemctl' }
  const probe = await run(tools.systemdRun, ['--user', '--scope', '--quiet', '-p', 'MemoryMax=64M', '-p', 'MemorySwapMax=0', '--', 'true'], 10_000)
  if (probe.code !== 0) {
    const why = probe.stderr.trim().split('\n')[0] || `exit ${probe.code}`
    return NO_MEMORY_CAP(`systemd-run --user --scope does not work here: ${why}`)
  }
  return systemdMemoryCap(tools, o.settleMs === undefined ? {} : { settleMs: o.settleMs })
}

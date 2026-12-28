/** The machine principiad runs on: cores, memory, disk, and on Google Cloud its machine type and zone. */
import { readFileSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import os from 'node:os'
import type { MachineInfo } from '@principia/protocol'
import { iso } from './util.ts'

const CPU_SAMPLE_MS = 300

function cpuTimes(): { busy: number; total: number } {
  let busy = 0
  let total = 0
  for (const { times: t } of os.cpus()) {
    const all = t.user + t.nice + t.sys + t.idle + t.irq
    total += all
    busy += all - t.idle
  }
  return { busy, total }
}

async function cpuPct(): Promise<number> {
  const a = cpuTimes()
  await new Promise((r) => setTimeout(r, CPU_SAMPLE_MS))
  const b = cpuTimes()
  return b.total > a.total ? Math.min(100, Math.max(0, ((b.busy - a.busy) / (b.total - a.total)) * 100)) : 0
}

/** /proc/meminfo in bytes: "available" counts the file cache the kernel gives back, "free" does not. */
export function parseMeminfo(text: string): { memory: MachineInfo['memory']; swap: MachineInfo['swap'] } | null {
  const get = (k: string): number | null => {
    const m = new RegExp(`^${k}:\\s+(\\d+) kB`, 'm').exec(text)
    return m ? Number(m[1]) * 1024 : null
  }
  const total = get('MemTotal')
  const available = get('MemAvailable')
  if (total === null || available === null) return null
  const swapTotal = get('SwapTotal') ?? 0
  return { memory: { total, used: total - available }, swap: swapTotal ? { total: swapTotal, used: swapTotal - (get('SwapFree') ?? swapTotal) } : null }
}

function memory(): { memory: MachineInfo['memory']; swap: MachineInfo['swap'] } {
  if (process.platform === 'linux') {
    try {
      const m = parseMeminfo(readFileSync('/proc/meminfo', 'utf8'))
      if (m) return m
    } catch {
      // no /proc: the total alone
    }
  }
  // macOS counts its cache as used, which would read as "always full"
  return { memory: { total: os.totalmem(), used: null }, swap: null }
}

function osName(): string {
  if (process.platform === 'linux') {
    try {
      const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(readFileSync('/etc/os-release', 'utf8'))
      if (m) return m[1]!
    } catch {
      // the kernel's name below
    }
  }
  return `${process.platform === 'darwin' ? 'macOS (Darwin)' : os.type()} ${os.release()}`
}

let cloud: Promise<MachineInfo['cloud']> | null = null

/** Google's metadata server, reachable only from inside one of its VMs (a link-local address) */
async function googleCloud(): Promise<MachineInfo['cloud']> {
  if (process.platform !== 'linux') return null
  const get = async (p: string): Promise<string> => {
    const r = await fetch(`http://169.254.169.254/computeMetadata/v1/instance/${p}`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(1000) })
    if (!r.ok || r.headers.get('metadata-flavor') !== 'Google') throw new Error('not Google Cloud')
    return (await r.text()).split('/').pop()!.trim()
  }
  try {
    const [machineType, zone] = await Promise.all([get('machine-type'), get('zone')])
    return { provider: 'Google Cloud', machineType, zone }
  } catch {
    return null
  }
}

export async function machineInfo(dataDir: string): Promise<MachineInfo> {
  // it does not change while principiad runs (resizing a VM restarts it)
  cloud ??= googleCloud()
  const [usedPct, fs, where] = await Promise.all([cpuPct(), statfs(dataDir), cloud])
  const cpus = os.cpus()
  return {
    hostname: os.hostname().split('.')[0]!,
    os: osName(),
    arch: os.arch(),
    cpu: { model: cpus[0]?.model.trim() || 'unknown', cores: Math.max(1, cpus.length), usedPct },
    ...memory(),
    disk: { total: fs.blocks * fs.bsize, used: (fs.blocks - fs.bfree) * fs.bsize },
    bootedAt: iso(Date.now() - os.uptime() * 1000),
    cloud: where,
  }
}

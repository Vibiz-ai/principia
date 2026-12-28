/** The server's size and load as the phone and the web show it. */
import type { MachineInfo } from '@principia/protocol'

export function gb(bytes: number): string {
  const v = bytes / 1024 ** 3
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} GB`
}

export interface Meter {
  label: string
  /** how big it is */
  size: string
  /** how much is in use, or null when the system does not say */
  detail: string | null
  pct: number | null
}

export function meters(m: MachineInfo): Meter[] {
  const of = (label: string, u: { total: number; used: number | null }): Meter => ({
    label,
    size: gb(u.total),
    detail: u.used === null ? null : `${gb(u.used)} used · ${gb(Math.max(0, u.total - u.used))} free`,
    pct: u.used === null || u.total === 0 ? null : Math.min(100, (u.used / u.total) * 100),
  })
  return [
    { label: 'CPU', size: `${m.cpu.cores} ${m.cpu.cores === 1 ? 'core' : 'cores'}`, detail: `${Math.round(m.cpu.usedPct)}% in use`, pct: m.cpu.usedPct },
    of('Memory (RAM)', m.memory),
    of('Disk', m.disk),
  ]
}

export function machineFacts(m: MachineInfo): [string, string][] {
  return [
    ['Machine', m.cloud ? `${m.cloud.machineType} · ${m.cloud.provider}, ${m.cloud.zone}` : m.hostname],
    ['Processor', `${m.cpu.model} · ${m.arch}`],
    ['System', m.os],
    ...(m.swap ? ([['Swap', gb(m.swap.total)]] as [string, string][]) : []),
  ]
}

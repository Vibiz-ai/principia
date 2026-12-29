/** The server's size and load as the phone and the web show it. */
import { chatMemoryMb, VM_SIZES, type MachineInfo } from '@principia/protocol'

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
    ['Per chat', `up to ${chatMemoryMb(m.memory.total) / 1024} GB of memory`],
    ...(m.swap ? ([['Swap', gb(m.swap.total)]] as [string, string][]) : []),
  ]
}

// Google's list prices per hour for one E2 core and one GB of memory (Dec 2026)
const PRICE: Record<string, [core: number, gb: number]> = {
  'us-central1': [0.02181, 0.002924],
  'europe-west1': [0.02399, 0.003216],
  'europe-west8': [0.0253, 0.003391],
  'southamerica-east1': [0.03462, 0.00464],
  'asia-southeast1': [0.02691, 0.003606],
}

export interface SizeChoice {
  type: string
  /** "8 cores · 64 GB" */
  label: string
  /** about what it costs a month running all the time (the machine only, no disk); null = no price known there */
  usd: number | null
  current: boolean
}

export function sizeChoices(current: string, zone: string | null): SizeChoice[] {
  const p = zone ? PRICE[zone.replace(/-[a-z]$/, '')] : undefined
  return VM_SIZES.map((s) => ({
    type: s.type,
    label: `${s.cores} cores · ${s.memoryGb} GB`,
    usd: p ? Math.round((730 * (s.cores * p[0] + s.memoryGb * p[1])) / 5) * 5 : null,
    current: s.type === current,
  }))
}

export const RESIZE_NOTE = 'Your VM goes off for a few minutes. Files and chats stay, and chats that were working continue when it is back.'
export const RESIZING = 'Changing the size. Your VM is off for a few minutes; this comes back by itself.'

import type { AgentState } from '@principia/protocol'

/** Vibiz brand blue and a small neutral palette. */
export const colors = {
  brand: '#0081C0',
  brandDark: '#006699',
  bg: '#F6F8FA',
  card: '#FFFFFF',
  text: '#0B1220',
  muted: '#5B6675',
  border: '#E3E8EE',
  danger: '#C62828',
  warn: '#B26A00',
  ok: '#1B7F3B',
  terminalBg: '#0B1220',
  terminalText: '#D7E0EA',
}

export const STATE_LABEL: Record<AgentState, string> = {
  idle: 'Idle',
  busy: 'Working',
  needs_input: 'Needs input',
  needs_permission: 'Needs permission',
  compacting: 'Compacting',
  done: 'Done',
  failed: 'Failed',
  interrupted: 'Interrupted',
}

export const STATE_COLOR: Record<AgentState, string> = {
  idle: colors.muted,
  busy: colors.brand,
  needs_input: colors.warn,
  needs_permission: colors.warn,
  compacting: colors.brand,
  done: colors.ok,
  failed: colors.danger,
  interrupted: colors.danger,
}

/** Attention first, then running, then ended. */
export const STATE_ORDER: Record<AgentState, number> = {
  needs_permission: 0,
  needs_input: 1,
  failed: 2,
  interrupted: 3,
  busy: 4,
  compacting: 5,
  idle: 6,
  done: 7,
}

export function ago(iso: string, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

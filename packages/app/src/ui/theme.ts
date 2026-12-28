import type { AgentState } from '@principia/protocol'
import { Platform } from 'react-native'

/**
 * Principia's look, taken from v1's iOS Theme.swift: near-black stone, cool greys, white as the only highlight.
 * No warm colour anywhere; "needs you" is ink (white), never amber.
 */
export const colors = {
  bg: '#0A0C0D',
  panel: '#161A1C',
  raised: '#1D2225',
  ink: '#EDF1F2',
  soft: '#CDD4D6',
  muted: '#98A2A6',
  faint: '#6C777B',
  line: 'rgba(255,255,255,0.08)',
  glass: 'rgba(255,255,255,0.05)',
  glassLine: 'rgba(255,255,255,0.10)',
  ok: '#A7C1B0',
  fail: '#E3868F',
  run: '#C3CBCE',
  // older names, kept for the screens that use them
  brand: '#EDF1F2',
  card: '#161A1C',
  text: '#EDF1F2',
  border: 'rgba(255,255,255,0.10)',
  danger: '#E3868F',
  warn: '#EDF1F2',
  terminalBg: '#050606',
  terminalText: '#CDD4D6',
}

export const fonts = {
  /** Cinzel, bundled by the expo-font config plugin (registered under its PostScript name) */
  display: 'Cinzel-SemiBold',
  displayMedium: 'Cinzel-Medium',
  mono: Platform.select({ ios: 'Menlo', default: 'monospace' }),
}

export const STATE_LABEL: Record<AgentState, string> = {
  idle: 'Idle',
  busy: 'Working',
  needs_input: 'Waiting for you',
  needs_permission: 'Needs approval',
  compacting: 'Compacting',
  done: 'Done',
  failed: 'Failed',
  interrupted: 'Interrupted',
}

/** The square status tile's colour. */
export const STATE_COLOR: Record<AgentState, string> = {
  idle: colors.faint,
  busy: colors.run,
  needs_input: colors.ink,
  needs_permission: colors.ink,
  compacting: colors.run,
  done: colors.ok,
  failed: colors.fail,
  interrupted: colors.fail,
}

/** Tiles that pulse. */
export const STATE_RUNNING: Record<AgentState, boolean> = {
  idle: false,
  busy: true,
  needs_input: false,
  needs_permission: false,
  compacting: true,
  done: false,
  failed: false,
  interrupted: false,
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

export function clock(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

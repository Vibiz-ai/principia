/**
 * The Activity page (`principia activity list`, CLI-FIRST.md §7 and §13.6): every command run, who ran it, what came of
 * it and whether it can be undone. The rows are the command layer's audit entries. Pure.
 */

/** cmd_audit as `activity list` returns it to the founder. */
export interface ActivityEntry {
  id: string
  at: string
  personId: string
  callerKind: 'founder' | 'general' | 'agent' | 'task' | 'slack'
  callerId: string
  companyId: string | null
  command: string
  channel: string | null
  args: string | null
  requestId: string | null
  outcome: 'ok' | 'error' | 'waiting' | 'replayed' | 'denied' | 'expired' | string
  errorCode: string | null
  durationMs: number
  approvalId: string | null
  undo: { path: string[]; args: unknown } | null
  undoneBy: string | null
}

/** "You (Mac)", "You (terminal)", "General", "An agent", "A task", "Slack". */
export function whoLabel(e: Pick<ActivityEntry, 'callerKind' | 'callerId'>): string {
  switch (e.callerKind) {
    case 'founder': {
      const via = e.callerId.split('/')[1] ?? ''
      return via === 'ui' ? 'You (Mac)' : via === 'cli' ? 'You (terminal)' : via === 'phone' ? 'You (phone)' : 'You'
    }
    case 'general':
      return 'General'
    case 'agent':
      return 'An agent'
    case 'task':
      return 'A task agent'
    case 'slack':
      return 'A Slack run'
  }
}

export function outcomeLabel(e: Pick<ActivityEntry, 'outcome' | 'errorCode' | 'undoneBy'>): { text: string; tone: 'passed' | 'failed' | 'warning' | 'idle' } {
  if (e.undoneBy) return { text: 'Undone', tone: 'idle' }
  switch (e.outcome) {
    case 'ok':
      return { text: 'Done', tone: 'passed' }
    case 'replayed':
      return { text: 'Retried (same result)', tone: 'idle' }
    case 'waiting':
      return { text: 'Waiting for you', tone: 'warning' }
    case 'denied':
      return { text: 'You said no', tone: 'idle' }
    case 'expired':
      return { text: 'Nobody answered', tone: 'idle' }
    default:
      return { text: e.errorCode ? `Failed: ${e.errorCode.replace(/_/g, ' ')}` : 'Failed', tone: 'failed' }
  }
}

export const canUndo = (e: Pick<ActivityEntry, 'outcome' | 'undo' | 'undoneBy'>): boolean => e.outcome === 'ok' && !!e.undo && !e.undoneBy

export type ActivityFilter = 'all' | 'you' | 'agents' | 'failed'
export function filterActivity(rows: readonly ActivityEntry[], f: ActivityFilter, text = ''): ActivityEntry[] {
  const q = text.trim().toLowerCase()
  return rows.filter((e) => {
    if (f === 'you' && e.callerKind !== 'founder') return false
    if (f === 'agents' && e.callerKind === 'founder') return false
    if (f === 'failed' && (e.outcome === 'ok' || e.outcome === 'replayed' || e.outcome === 'waiting')) return false
    return !q || e.command.includes(q) || e.callerId.toLowerCase().includes(q) || (e.args ?? '').toLowerCase().includes(q)
  })
}

/** The args the row was run with, as an object for "Copy as command" (secrets were never recorded). */
export function argsOf(e: Pick<ActivityEntry, 'args'>): Record<string, unknown> {
  if (!e.args) return {}
  try {
    const v = JSON.parse(e.args) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * The human summary of a plan: counts, then what maps cleanly and what needs a human, by kind. It names items and
 * reasons only: never prompts, instructions or secret values.
 */
import type { ImportResult, ReviewKind, ReviewStatus } from './plan.ts'

const KINDS: ReviewKind[] = ['schedule', 'workflow', 'company', 'repo', 'agent', 'secret']

export function tally(r: ImportResult): Record<ReviewKind, Record<ReviewStatus, number>> {
  const out = Object.fromEntries(KINDS.map((k) => [k, { clean: 0, needs_human: 0, skip: 0 }])) as Record<ReviewKind, Record<ReviewStatus, number>>
  for (const i of r.review) out[i.kind][i.status]++
  return out
}

export function formatSummary(r: ImportResult, o: { names?: boolean } = {}): string {
  const names = o.names ?? true
  const c = r.plan.counts
  const t = tally(r)
  const lines = [
    `Principia v1 -> v2 import plan (read ${r.plan.readAt}, read-only)`,
    `v1 has ${c.schedules} schedules (${c.enabledSchedules} enabled), ${c.workflows} workflows, ${c.agents} company agents, ${c.repos} company repos, ${c.secrets} company secrets.`,
    `v2 would get ${r.projects.length} projects, ${r.routines.filter((x) => x.input && x.enabledInV1 && !x.blockers.length).length} routines ready to move, ${r.agentPresets.length} agent presets (in NOTES.md), ${r.projects.reduce((n, p) => n + p.envKeys.length, 0)} env key names.`,
    '',
    'kind       clean  needs human  skip',
    ...KINDS.map((k) => `${k.padEnd(10)} ${String(t[k].clean).padStart(5)}  ${String(t[k].needs_human).padStart(11)}  ${String(t[k].skip).padStart(4)}`),
  ]
  const open = r.review.filter((i) => i.status === 'needs_human')
  if (open.length) {
    lines.push('', 'Needs a human:')
    for (const i of open) lines.push(names ? `- ${i.kind} "${i.name}" (${i.v1Id}): ${i.reasons.join('; ')}` : `- ${i.kind} ${i.v1Id}: ${i.reasons.join('; ')}`)
  }
  lines.push('', 'Secret values are not in this plan: they move in a separate explicit step. Routines move one at a time (import.routine).')
  return lines.join('\n')
}

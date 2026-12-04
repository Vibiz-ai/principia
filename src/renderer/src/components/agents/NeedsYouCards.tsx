/**
 * The Agents page's Needs you (CLI-FIRST.md §13.6.1): the cards that have no chat or run to sit in. A founder-only
 * command from a paired terminal (`principia business create …`) hangs its approval card on a "Terminal" root with no
 * session and no run (askRoot.ts), and a workflow proposal whose session ended has no terminal to pin to. Both land
 * here: ⌘J and the status bar's "needs you" open the Agents page for them, and openApproval falls back to it.
 * Approve runs the waiting command (the same as `principia approval approve <id>`).
 */
import { useMemo } from 'react'
import type { Ask } from '@shared/live'
import type { AuthorDraft } from '@shared/authoring'
import type { Id } from '@shared/types'
import { AskCard } from './AskCard'
import { ApprovalCard } from '../author/ApprovalCard'
import { focusAgent, useNeeds, useOpenAsks } from '../../state/live'
import { usePendingDrafts } from '../../state/authoring'
import { useStore } from '../../state/store'

/** Open asks with no chat and no run to show them (the paired terminal's cards), limited to the asks in scope. */
export function sessionlessAsks(asks: readonly Ask[], inScope: ReadonlySet<Id>): Ask[] {
  return asks.filter((a) => a.status === 'open' && !a.sessionId && !a.runId && inScope.has(a.id))
}

/** Pending proposals, plus the one openApproval just focused (it may be decided already: its outcome shows). */
export function draftsToShow(pending: readonly AuthorDraft[], focused: AuthorDraft | null): AuthorDraft[] {
  return focused && !pending.some((d) => d.id === focused.id) ? [focused, ...pending] : [...pending]
}

export function NeedsYouCards({ scope }: { scope: Id | null }): React.JSX.Element | null {
  const needs = useNeeds(scope ?? 'all')
  const open = useOpenAsks()
  const asks = useMemo(() => sessionlessAsks(open, new Set(needs.items.map((i) => i.askId).filter((x): x is Id => !!x))), [open, needs])
  const pending = usePendingDrafts()
  const focusId = useStore((s) => s.approvalFocus?.draftId ?? null)
  const focused = useStore((s) => (focusId ? (s.drafts[focusId] ?? null) : null))
  const drafts = useMemo(() => draftsToShow(pending, focused), [pending, focused])
  if (!asks.length && !drafts.length) return null
  return (
    <section className="team5-needs" aria-label="Needs you" data-agents="needs-you">
      <div className="team5-dep__head">
        <span className="team5-dep__name">Needs you</span>
        <span className="team5-dep__charter">Approve runs the waiting command; Deny drops it.</span>
      </div>
      {asks.length > 0 && (
        <div className="arow__asks">
          {asks.map((a, i) => (
            <AskCard key={a.id} ask={a} hotkeys={i === 0} onOpen={() => void focusAgent(a.agentId, a.id)} />
          ))}
        </div>
      )}
      {drafts.length > 0 && (
        <div className="hub__approvals">
          {drafts.map((d, i) => (
            <ApprovalCard key={d.id} draft={d} hotkeys={i === 0 && !asks.length} />
          ))}
        </div>
      )}
    </section>
  )
}

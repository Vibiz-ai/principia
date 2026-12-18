/**
 * An approval as a card (the phone's chat card): what it wants, the command, a note for the agent that turns Deny
 * into "Deny and send", and Allow. Risky approvals need Face ID on the phone, so the web only denies them.
 */
import type { Approval } from '@principia/protocol'
import { useState } from 'react'
import { useAction } from '../lib/hooks.tsx'
import { Button, ErrorLine, Tile, ago, colors } from './kit.tsx'

export function needsPhone(a: Pick<Approval, 'risky' | 'kind'>): boolean {
  return a.risky || a.kind === 'risky_action'
}

export function ApprovalCard({ approval: a, onDone }: { approval: Approval; onDone: () => void }) {
  const action = useAction()
  const [note, setNote] = useState('')
  const untrusted = a.kind === 'peer_request'
  const decide = async (decision: 'approve' | 'deny') => {
    const n = note.trim()
    const r = await action.run(`decide:${a.id}:${decision}`, 'approval.decide', { approvalId: a.id, decision, ...(n ? { note: n } : {}) })
    if (r) {
      setNote('')
      onDone()
    }
  }
  const busy = action.busy(`decide:${a.id}:approve`) || action.busy(`decide:${a.id}:deny`)
  return (
    <article className="card card-strong approval" aria-label={a.title}>
      <div className="card-top">
        <Tile color={colors.ink} />
        <span className="kicker-text kicker-inline">{untrusted ? 'Coworker request' : 'Needs you'}</span>
        <span className="grow" />
        <span className="muted small">{ago(a.requestedAt)} ago</span>
      </div>
      <h3 className="card-title">{a.title}</h3>
      {untrusted ? <p className="note">Untrusted text from a coworker, shown in full. It runs sandboxed only if you approve.</p> : null}
      {a.cmd ? (
        <pre className="code">
          {a.cmd}
          {a.args != null ? ` ${JSON.stringify(a.args)}` : ''}
        </pre>
      ) : null}
      {a.detail ? <pre className={untrusted ? 'detail untrusted' : 'detail'}>{a.detail}</pre> : null}
      <input className="input" aria-label="Note for the agent" placeholder="Add a note for the agent…" value={note} onChange={(e) => setNote(e.target.value)} />
      <ErrorLine text={action.error} onClose={action.clearError} />
      <div className="actions">
        <Button kind="secondary" className="grow" disabled={busy} onClick={() => void decide('deny')}>
          {note.trim() ? 'Deny and send' : 'Deny'}
        </Button>
        {needsPhone(a) ? (
          <Button kind="secondary" className="grow" disabled title="Risky actions need Face ID on your phone">
            Approve on phone
          </Button>
        ) : (
          <Button kind="primary" className="grow" disabled={busy} onClick={() => void decide('approve')}>
            Approve
          </Button>
        )}
      </div>
    </article>
  )
}

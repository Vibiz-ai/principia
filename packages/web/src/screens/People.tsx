import type { Contact, Invite, PeerMessage } from '@principia/protocol'
import { useMemo, useRef, useState } from 'react'
import { useAction, useEvents, useQuery } from '../lib/hooks.tsx'
import { Empty, ErrorBar, Section, ago } from '../lib/ui.tsx'

function PeerRequest({ message, contact, onDecided }: { message: PeerMessage; contact: Contact | undefined; onDecided: () => void }) {
  const action = useAction()
  const p = message.payload
  if (p.kind !== 'request') return null
  const decide = async (decision: 'approve' | 'deny') => {
    if (!message.approvalId) return
    const r = await action.run(`decide:${message.approvalId}:${decision}`, 'approval.decide', { approvalId: message.approvalId, decision })
    if (r) onDecided()
  }
  const busy = message.approvalId ? action.busy(`decide:${message.approvalId}:approve`) || action.busy(`decide:${message.approvalId}:deny`) : true
  return (
    <article className="card" aria-label={`Request from ${contact?.name ?? 'a contact'}`}>
      <div className="card-head">
        <span className="tag tag-peer_request">
          {contact?.name ?? 'Unknown contact'} → {p.toAgent}
        </span>
        <span className="muted">{ago(message.createdAt)}</span>
      </div>
      <p className="warn">Untrusted text, shown in full. It runs in a sandbox (shared worktree only, no secrets) after you approve.</p>
      <pre className="detail untrusted">{p.text}</pre>
      <ErrorBar error={action.error} onClose={action.clearError} />
      <div className="actions">
        <button className="btn primary" disabled={busy} onClick={() => void decide('approve')}>
          Approve
        </button>
        <button className="btn" disabled={busy} onClick={() => void decide('deny')}>
          Deny
        </button>
      </div>
    </article>
  )
}

function Invites({ onAccepted }: { onAccepted: () => void }) {
  const action = useAction()
  const [invite, setInvite] = useState<Invite | null>(null)
  const [code, setCode] = useState('')
  const n = useRef(0)
  const create = async (kind: 'link' | 'code') => {
    const r = await action.run(`invite.create:${kind}:${n.current}`, 'invite.create', { kind })
    if (r && r.status === 'ok') {
      n.current++
      setInvite(r.result)
    }
  }
  const accept = async () => {
    const v = code.trim()
    if (v.length < 4) return
    const r = await action.run(`invite.accept:${v}`, 'invite.accept', { invite: v })
    if (r) {
      setCode('')
      onAccepted()
    }
  }
  return (
    <div className="form">
      <div className="form-row">
        <button className="btn small" disabled={action.busy(`invite.create:link:${n.current}`)} onClick={() => void create('link')}>
          Invite link (24h)
        </button>
        <button className="btn small" disabled={action.busy(`invite.create:code:${n.current}`)} onClick={() => void create('code')}>
          Short code (1h)
        </button>
      </div>
      {invite ? (
        <p className="invite">
          <span className="mono">{invite.value}</span>
          <span className="muted"> · one use, expires {ago(invite.expiresAt)}</span>
        </p>
      ) : null}
      <form
        className="form-row"
        onSubmit={(e) => {
          e.preventDefault()
          void accept()
        }}
      >
        <input aria-label="Invite link or code" placeholder="paste a coworker's link or code" value={code} onChange={(e) => setCode(e.target.value)} />
        <button className="btn" type="submit" disabled={code.trim().length < 4 || action.busy(`invite.accept:${code.trim()}`)}>
          Accept
        </button>
      </form>
      <ErrorBar error={action.error} onClose={action.clearError} />
    </div>
  )
}

export function People() {
  const contacts = useQuery('contact.list', {})
  const peers = useQuery('peer.list', { direction: 'in', limit: 100 })
  useEvents((e) => {
    if (!e || e.body.type === 'peer.updated' || e.body.type.startsWith('approval.')) peers.reload()
    if (!e) contacts.reload()
  })
  const byId = useMemo(() => new Map((contacts.data?.items ?? []).map((c) => [c.id, c])), [contacts.data])
  const pending = (peers.data?.items ?? []).filter((m) => m.status === 'pending' && m.payload.kind === 'request')
  const list = contacts.data?.items ?? []
  return (
    <div>
      <ErrorBar error={contacts.error ?? peers.error} />
      <Section title={`Requests${pending.length ? ` (${pending.length})` : ''}`}>
        {pending.length === 0 && !peers.loading ? <Empty>No coworker requests waiting.</Empty> : null}
        {pending.map((m) => (
          <PeerRequest key={m.id} message={m} contact={byId.get(m.contactId)} onDecided={peers.reload} />
        ))}
      </Section>
      <Section title="Contacts">
        <Invites onAccepted={contacts.reload} />
        {list.length === 0 && !contacts.loading ? <Empty>No contacts yet. Send an invite.</Empty> : null}
        <ul className="list">
          {list.map((c) => (
            <li key={c.id} className="card">
              <div className="row-main">
                <strong>{c.name}</strong>
                <span className="muted mono">{c.identity.serverId}</span>
                <span className="muted">
                  may ask: {c.policy.agents.length ? c.policy.agents.join(', ') : 'no agents'} ·{' '}
                  {c.policy.requireApproval ? 'you approve each request' : 'runs without approval'} · {c.policy.maxRequestsPerHour}/h
                </span>
                <span className="muted">last message {ago(c.lastMessageAt)}</span>
              </div>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  )
}

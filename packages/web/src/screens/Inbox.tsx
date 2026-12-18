import type { Approval, InboxItem } from '@principia/protocol'
import { useAction, useEvents, useQuery } from '../lib/hooks.tsx'
import { Empty, ErrorBar, Section, ago } from '../lib/ui.tsx'

const KIND_LABEL: Record<Approval['kind'], string> = {
  permission: 'Permission',
  command: 'Command',
  peer_request: 'Coworker request',
  risky_action: 'Risky action',
}

export function ApprovalCard({ approval, onDecided }: { approval: Approval; onDecided: () => void }) {
  const action = useAction()
  const decide = async (decision: 'approve' | 'deny') => {
    const r = await action.run(`decide:${approval.id}:${decision}`, 'approval.decide', { approvalId: approval.id, decision })
    if (r) onDecided()
  }
  const busy = action.busy(`decide:${approval.id}:approve`) || action.busy(`decide:${approval.id}:deny`)
  const untrusted = approval.kind === 'peer_request'
  return (
    <article className="card" aria-label={approval.title}>
      <div className="card-head">
        <span className={`tag tag-${approval.kind}`}>{KIND_LABEL[approval.kind]}</span>
        <span className="muted">{ago(approval.requestedAt)}</span>
      </div>
      <h3>{approval.title}</h3>
      {untrusted ? <p className="warn">Untrusted text from a coworker, shown in full. It runs sandboxed only if you approve.</p> : null}
      {approval.detail ? <pre className={untrusted ? 'detail untrusted' : 'detail'}>{approval.detail}</pre> : null}
      {approval.cmd ? <p className="muted mono">{approval.cmd}</p> : null}
      <ErrorBar error={action.error} onClose={action.clearError} />
      <div className="actions">
        {approval.risky ? (
          <button className="btn" disabled title="Risky actions need Face ID on your phone">
            Approve on phone
          </button>
        ) : (
          <button className="btn primary" disabled={busy} onClick={() => void decide('approve')}>
            Approve
          </button>
        )}
        <button className="btn" disabled={busy} onClick={() => void decide('deny')}>
          Deny
        </button>
      </div>
    </article>
  )
}

function InboxCard({ item, onResolved }: { item: InboxItem; onResolved: () => void }) {
  const action = useAction()
  const resolve = async () => {
    const r = await action.run(`resolve:${item.id}`, 'inbox.resolve', { itemId: item.id })
    if (r) onResolved()
  }
  return (
    <article className={`card ${item.readAt ? '' : 'unread'}`} aria-label={item.title}>
      <div className="card-head">
        <span className={`tag tag-${item.kind}`}>{item.kind.replace('_', ' ')}</span>
        <span className="muted">{ago(item.createdAt)}</span>
      </div>
      <h3>{item.title}</h3>
      {item.body ? <pre className="detail">{item.body}</pre> : null}
      <ErrorBar error={action.error} onClose={action.clearError} />
      <div className="actions">
        {item.agentId ? (
          <a className="btn" href={`#/agents/${item.agentId}`}>
            Open agent
          </a>
        ) : null}
        <button className="btn" disabled={action.busy(`resolve:${item.id}`)} onClick={() => void resolve()}>
          Done
        </button>
      </div>
    </article>
  )
}

export function Inbox() {
  const approvals = useQuery('approval.list', { status: ['pending'], limit: 100 })
  const inbox = useQuery('inbox.list', { unresolvedOnly: true, limit: 100 })
  const queue = useQuery('queue.status', {})
  const action = useAction()

  useEvents((e) => {
    if (!e) {
      approvals.reload()
      inbox.reload()
      queue.reload()
      return
    }
    const t = e.body.type
    if (t.startsWith('approval.')) approvals.reload()
    if (t.startsWith('inbox.') || t.startsWith('approval.')) inbox.reload()
    if (t === 'queue.updated') queue.reload()
  })

  const pending = approvals.data?.items ?? []
  const pendingIds = new Set(pending.map((a) => a.id))
  // approval items are shown as approval cards; the rest as inbox cards
  const items = (inbox.data?.items ?? []).filter((i) => !(i.approvalId && pendingIds.has(i.approvalId)))
  const q = queue.data

  return (
    <div>
      {q?.paused ? (
        <div className="banner" role="status">
          <span>
            Queue paused{q.reason ? ` (${q.reason.replace('_', ' ')})` : ''}
            {q.resumeAt ? `, resumes ${ago(q.resumeAt)}` : ''}. Running agents continue; nothing new starts.
          </span>
          <button
            className="btn"
            disabled={action.busy('queue.resume')}
            onClick={() => void action.run('queue.resume', 'queue.resume', {}).then((r) => r && queue.reload())}
          >
            Resume
          </button>
        </div>
      ) : null}
      <ErrorBar error={approvals.error ?? inbox.error ?? action.error} />
      <Section title={`Approvals${pending.length ? ` (${pending.length})` : ''}`}>
        {pending.length === 0 && !approvals.loading ? <Empty>Nothing waits for your approval.</Empty> : null}
        {pending.map((a) => (
          <ApprovalCard key={a.id} approval={a} onDecided={() => (approvals.reload(), inbox.reload())} />
        ))}
      </Section>
      <Section title="Needs you">
        {items.length === 0 && !inbox.loading ? <Empty>Inbox zero.</Empty> : null}
        {items.map((i) => (
          <InboxCard key={i.id} item={i} onResolved={inbox.reload} />
        ))}
      </Section>
    </div>
  )
}

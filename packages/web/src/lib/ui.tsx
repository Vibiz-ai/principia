import type { AgentState } from '@principia/protocol'
import type { ReactNode } from 'react'

export function ago(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '—'
  const s = Math.round((now - Date.parse(iso)) / 1000)
  const future = s < 0
  const a = Math.abs(s)
  const v = a < 60 ? `${a}s` : a < 3600 ? `${Math.floor(a / 60)}m` : a < 86400 ? `${Math.floor(a / 3600)}h` : `${Math.floor(a / 86400)}d`
  return future ? `in ${v}` : `${v} ago`
}

const STATE_LABEL: Record<AgentState, string> = {
  idle: 'idle',
  busy: 'working',
  needs_input: 'needs input',
  needs_permission: 'needs permission',
  compacting: 'compacting',
  done: 'done',
  failed: 'failed',
  interrupted: 'interrupted',
}

export function StatePill({ state }: { state: AgentState }) {
  return <span className={`pill pill-${state}`}>{STATE_LABEL[state]}</span>
}

export function ErrorBar({ error, onClose }: { error: string | null; onClose?: () => void }) {
  if (!error) return null
  return (
    <div className="error" role="alert">
      <span>{error}</span>
      {onClose ? (
        <button className="link" onClick={onClose} aria-label="Dismiss">
          ×
        </button>
      ) : null}
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>
}

export function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="section">
      <div className="section-head">
        <h2>{title}</h2>
        {right}
      </div>
      {children}
    </section>
  )
}

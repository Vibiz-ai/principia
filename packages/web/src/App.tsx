import { useState } from 'react'
import { errorText, useConnection, useEvents, useQuery, useRoute } from './lib/hooks.tsx'
import { AgentDetail } from './screens/AgentDetail.tsx'
import { Agents } from './screens/Agents.tsx'
import { Inbox } from './screens/Inbox.tsx'
import { People } from './screens/People.tsx'
import { Projects } from './screens/Projects.tsx'
import { Routines } from './screens/Routines.tsx'
import type { PrincipiaClient } from './lib/client.ts'
import { pairBrowser } from './lib/pairing.ts'
import { ErrorBar } from './lib/ui.tsx'

const TABS = [
  ['inbox', 'Inbox'],
  ['agents', 'Agents'],
  ['projects', 'Projects'],
  ['routines', 'Routines'],
  ['people', 'People'],
] as const

export function App({ onSignOut }: { onSignOut?: () => void }) {
  const [parts, go] = useRoute()
  const tab = parts[0] ?? 'inbox'
  const conn = useConnection()
  const status = useQuery('status', {})
  useEvents((e) => {
    if (!e || e.body.type.startsWith('inbox.') || e.body.type === 'queue.updated') status.reload()
  })
  const unresolved = status.data?.inboxUnresolved ?? 0

  let screen
  if (tab === 'agents' && parts[1]) screen = <AgentDetail key={parts[1]} agentId={parts[1]} />
  else if (tab === 'agents') screen = <Agents />
  else if (tab === 'projects') screen = <Projects go={go} />
  else if (tab === 'routines') screen = <Routines />
  else if (tab === 'people') screen = <People />
  else screen = <Inbox />

  return (
    <div className="app">
      <header className="top">
        <span className="brand">Principia</span>
        <span className={`dot dot-${conn}`} title={`live updates: ${conn}`} aria-label={`connection ${conn}`} />
        {onSignOut ? (
          <button className="link" onClick={onSignOut}>
            Sign out
          </button>
        ) : null}
      </header>
      <nav className="nav" aria-label="Sections">
        {TABS.map(([id, label]) => (
          <a key={id} href={`#/${id}`} className={tab === id ? 'on' : ''} aria-current={tab === id ? 'page' : undefined}>
            {label}
            {id === 'inbox' && unresolved > 0 ? <span className="badge">{unresolved}</span> : null}
          </a>
        ))}
      </nav>
      <main className="main">
        {(status.errorCode === 'unauthorized' || status.errorCode === 'revoked') && onSignOut ? (
          <ErrorBar error="This browser's device token no longer works (revoked?). Sign out and pair again." />
        ) : null}
        {screen}
      </main>
    </div>
  )
}

/** First run: pair this browser with a pairing link from `principia device pair.start` (or paste a device token). */
export function Connect({ client, onToken }: { client: PrincipiaClient; onToken: (token: string) => void }) {
  const [uri, setUri] = useState('')
  const [name, setName] = useState('Browser')
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const pair = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await pairBrowser(client, uri, name.trim() || 'Browser')
      onToken(r.token)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="connect">
      <h1 className="brand">Principia</h1>
      <p className="muted">Pair this browser with your server. On the server run <code>principia device pair.start</code> and paste the link.</p>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          void pair()
        }}
      >
        <input aria-label="Pairing link" placeholder="principia://pair?d=…" value={uri} onChange={(e) => setUri(e.target.value)} />
        <input aria-label="Device name" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn primary" type="submit" disabled={busy || !uri.trim()}>
          Pair
        </button>
      </form>
      <details>
        <summary className="muted">I already have a device token</summary>
        <form
          className="form-row"
          onSubmit={(e) => {
            e.preventDefault()
            if (token.trim()) onToken(token.trim())
          }}
        >
          <input aria-label="Device token" type="password" value={token} onChange={(e) => setToken(e.target.value)} />
          <button className="btn" type="submit" disabled={!token.trim()}>
            Use token
          </button>
        </form>
      </details>
      <ErrorBar error={error} />
    </div>
  )
}

import { useEffect, useState, type ReactNode } from 'react'
import type { PrincipiaClient } from './lib/client.ts'
import { errorText, useConnection, useEvents, useQuery, useRoute } from './lib/hooks.tsx'
import { pairBrowser, parsePairingUri } from './lib/pairing.ts'
import { AgentDetail } from './screens/AgentDetail.tsx'
import { Chats } from './screens/Chats.tsx'
import { Connections } from './screens/Connections.tsx'
import { ArchMark, Button, CalendarIcon, ErrorLine, ExitIcon, FolderIcon, HomeIcon, IconButton, LinkIcon, MenuIcon, Tile, colors } from './screens/kit.tsx'
import { Projects } from './screens/Projects.tsx'
import { Schedule } from './screens/Schedule.tsx'
import { fromQr, loadServerInfo, saveServerInfo } from './screens/serverInfo.ts'

type Place = 'chats' | 'schedule' | 'projects' | 'connections'

const PLACES: Array<{ id: Place; label: string; icon: ReactNode }> = [
  { id: 'chats', label: 'Chats', icon: <HomeIcon size={20} /> },
  { id: 'schedule', label: 'Schedule', icon: <CalendarIcon size={20} /> },
  { id: 'projects', label: 'Projects', icon: <FolderIcon size={20} /> },
  { id: 'connections', label: 'Connections', icon: <LinkIcon size={20} /> },
]

/** Older addresses (v2's first web client) still land somewhere sensible. */
function placeOf(first: string | undefined): Place {
  switch (first) {
    case 'schedule':
    case 'routines':
      return 'schedule'
    case 'projects':
      return 'projects'
    case 'connections':
    case 'people':
    case 'accounts':
    case 'devices':
      return 'connections'
    default:
      return 'chats'
  }
}

/** The phone's drawer as a sidebar: the server on top, then the places; Sign out at the bottom. */
function Sidebar({ place, needs, onSignOut, onNavigate }: { place: Place; needs: number; onSignOut?: (() => void) | undefined; onNavigate: () => void }) {
  const conn = useConnection()
  const name = loadServerInfo().serverName ?? 'Principia'
  const connText = conn === 'open' ? 'Online' : conn === 'connecting' ? 'Connecting…' : 'Offline · reconnecting'
  return (
    <div className="sidebar-inner">
      <div className="server">
        <ArchMark size={30} />
        <div className="server-text">
          <span className="server-name">{name}</span>
          <span className="server-conn" aria-live="polite">
            <Tile color={conn === 'open' ? colors.ok : conn === 'connecting' ? colors.run : colors.fail} running={conn === 'connecting'} size={7} />
            {connText}
          </span>
        </div>
      </div>
      <nav aria-label="Sections" className="places">
        {PLACES.map((p) => (
          <a key={p.id} href={`#/${p.id === 'chats' ? '' : p.id}`} className={`place${place === p.id ? ' on' : ''}`} aria-current={place === p.id ? 'page' : undefined} onClick={onNavigate}>
            {p.icon}
            <span className="place-label">{p.label}</span>
            {p.id === 'chats' && needs > 0 ? (
              <span className="badge" aria-label={`${needs} need you`}>
                {needs}
              </span>
            ) : null}
          </a>
        ))}
      </nav>
      <span className="grow" />
      {onSignOut ? (
        <button type="button" className="place" onClick={onSignOut}>
          <ExitIcon size={20} />
          <span className="place-label">Sign out</span>
        </button>
      ) : null}
    </div>
  )
}

export function App({ onSignOut }: { onSignOut?: () => void }) {
  const [parts, go] = useRoute()
  const place = placeOf(parts[0])
  const agentId = parts[0] === 'agents' && parts[1] ? parts[1] : null
  const [drawer, setDrawer] = useState(false)
  const status = useQuery('status', {})
  useEvents((e) => {
    if (!e || e.body.type.startsWith('inbox.') || e.body.type === 'queue.updated') status.reload()
  })
  const needs = status.data?.inboxUnresolved ?? 0

  // the drawer closes on navigation and on Escape
  const route = parts.join('/')
  useEffect(() => setDrawer(false), [route])
  useEffect(() => {
    if (!drawer) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setDrawer(false)
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [drawer])

  let screen
  if (agentId) screen = <AgentDetail key={agentId} agentId={agentId} />
  else if (place === 'schedule') screen = <Schedule go={go} />
  else if (place === 'projects') screen = <Projects go={go} />
  else if (place === 'connections') screen = <Connections />
  else screen = <Chats />

  return (
    <div className={`app${drawer ? ' drawer-open' : ''}`}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <IconButton label="Open menu" aria-expanded={drawer} aria-controls="sidebar" onClick={() => setDrawer(true)}>
          <MenuIcon size={20} />
        </IconButton>
        <span className="topbar-name">{loadServerInfo().serverName ?? 'Principia'}</span>
      </header>
      {drawer ? <button type="button" className="scrim" aria-label="Close menu" onClick={() => setDrawer(false)} /> : null}
      <aside id="sidebar" className="sidebar" aria-label="Menu">
        <Sidebar place={place} needs={needs} onSignOut={onSignOut} onNavigate={() => setDrawer(false)} />
      </aside>
      <main id="main" className="main" tabIndex={-1}>
        {(status.errorCode === 'unauthorized' || status.errorCode === 'revoked') && onSignOut ? (
          <ErrorLine text="This browser's device token no longer works (revoked?). Sign out and pair again." />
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
      saveServerInfo({ ...fromQr(parsePairingUri(uri)), deviceId: r.device.id })
      onToken(r.token)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="connect">
      <ArchMark size={52} />
      <h1 className="display">Principia</h1>
      <p className="soft">
        Pair this browser with your server. On the server run <code>principia device pair.start</code>, or use Connections → Pair a new device on a browser that is already paired, and
        paste the link.
      </p>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          void pair()
        }}
      >
        <input className="input" aria-label="Pairing link" placeholder="principia://pair?d=…" value={uri} onChange={(e) => setUri(e.target.value)} />
        <input className="input" aria-label="Device name" value={name} onChange={(e) => setName(e.target.value)} />
        <Button kind="primary" type="submit" disabled={busy || !uri.trim()}>
          Pair
        </Button>
      </form>
      <details className="details">
        <summary className="muted">I already have a device token</summary>
        <form
          className="form-row"
          onSubmit={(e) => {
            e.preventDefault()
            if (token.trim()) onToken(token.trim())
          }}
        >
          <input className="input" aria-label="Device token" type="password" value={token} onChange={(e) => setToken(e.target.value)} />
          <Button type="submit" disabled={!token.trim()}>
            Use token
          </Button>
        </form>
      </details>
      <ErrorLine text={error} />
    </main>
  )
}

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { PrincipiaClient } from './lib/client.ts'
import { errorText, useConnection, useEvents, useQuery, useRoute, useWide } from './lib/hooks.tsx'
import { desktop } from './lib/desktop.ts'
import { pairBrowser, parsePairingUri } from './lib/pairing.ts'
import { useServers } from './lib/servers.tsx'
import { AgentDetail } from './screens/AgentDetail.tsx'
import { Chats } from './screens/Chats.tsx'
import { ChatSidebar } from './screens/ChatSidebar.tsx'
import { NewChat } from './screens/NewChat.tsx'
import { GetVm } from './screens/GetVm.tsx'
import { Library } from './screens/Library.tsx'
import { SessionDetail, Sessions } from './screens/Sessions.tsx'
import { sessionKeyFromRoute } from './screens/sessions.ts'
import { Connections } from './screens/Connections.tsx'
import { ArchMark, BookIcon, Button, CalendarIcon, ClockIcon, ErrorLine, ExitIcon, FolderIcon, HomeIcon, IconButton, LinkIcon, MenuIcon, Tile, colors } from './screens/kit.tsx'
import { Projects } from './screens/Projects.tsx'
import { Schedule } from './screens/Schedule.tsx'
import { ServerSwitcher } from './screens/Servers.tsx'
import { fromQr, loadServerInfo, saveServerInfo } from './screens/serverInfo.ts'

type Place = 'chats' | 'library' | 'sessions' | 'schedule' | 'projects' | 'connections'

const PLACES: Array<{ id: Place; label: string; icon: ReactNode }> = [
  { id: 'chats', label: 'Chats', icon: <HomeIcon size={20} /> },
  { id: 'library', label: 'Library', icon: <BookIcon size={20} /> },
  { id: 'sessions', label: 'Sessions', icon: <ClockIcon size={20} /> },
  { id: 'schedule', label: 'Schedule', icon: <CalendarIcon size={20} /> },
  { id: 'projects', label: 'Projects', icon: <FolderIcon size={20} /> },
  { id: 'connections', label: 'Connections', icon: <LinkIcon size={20} /> },
]

/** Older addresses (v2's first web client) still land somewhere sensible. */
function placeOf(first: string | undefined): Place {
  switch (first) {
    case 'library':
      return 'library'
    case 'sessions':
      return 'sessions'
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

/**
 * Narrow: the phone's drawer, the server on top, then the places. Wide: the chats themselves, with the places as a row
 * of icons at the bottom.
 */
function Sidebar({ place, needs, wide, agentId, onSignOut, onNavigate }: { place: Place; needs: number; wide: boolean; agentId: string | null; onSignOut?: (() => void) | undefined; onNavigate: () => void }) {
  const conn = useConnection()
  const servers = useServers()
  const name = loadServerInfo().serverName ?? 'Principia'
  const connText = conn === 'open' ? 'Online' : conn === 'connecting' ? 'Connecting…' : 'Offline · reconnecting'
  const signOut = onSignOut ? (
    <button type="button" className="place" onClick={onSignOut} title={wide ? 'Sign out' : undefined}>
      <ExitIcon size={20} />
      <span className="place-label">Sign out</span>
    </button>
  ) : null
  return (
    <div className={`sidebar-inner${wide ? ' sidebar-wide' : ''}`}>
      {servers ? (
        // the Mac app: the server name is a switcher (VM / This Mac)
        <ServerSwitcher />
      ) : (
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
      )}
      {wide ? <ChatSidebar agentId={agentId} onNavigate={onNavigate} /> : null}
      <nav aria-label="Sections" className={wide ? 'places-row' : 'places'}>
        {PLACES.filter((p) => !wide || p.id !== 'chats').map((p) => (
          <a key={p.id} href={`#/${p.id === 'chats' ? '' : p.id}`} className={`place${place === p.id ? ' on' : ''}`} aria-current={place === p.id ? 'page' : undefined} title={wide ? p.label : undefined} onClick={onNavigate}>
            {p.icon}
            <span className="place-label">{p.label}</span>
            {p.id === 'chats' && needs > 0 ? (
              <span className="badge" aria-label={`${needs} need you`}>
                {needs}
              </span>
            ) : null}
          </a>
        ))}
        {wide ? signOut : null}
      </nav>
      {wide ? null : (
        <>
          <span className="grow" />
          {signOut}
        </>
      )}
    </div>
  )
}

/** Signing out needs a new pairing link to undo, so it asks first. Cancel has the focus: Enter keeps you in. */
function SignOutDialog({ onClose, onSignOut }: { onClose: () => void; onSignOut: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    box.current?.querySelector('button')?.focus()
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [])
  return (
    <div className="dialog-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="signout-title" aria-describedby="signout-text">
        <h2 id="signout-title" className="dialog-title">
          Sign out?
        </h2>
        <p id="signout-text" className="muted">
          Your agents keep running. To get back in you need a new pairing link: Connections → Pair a new device on your phone or another paired device, or{' '}
          <code>principia device pair start</code> on the VM.
        </p>
        <div className="actions">
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={busy} onClick={() => (setBusy(true), onSignOut())}>
            Sign out
          </Button>
        </div>
      </div>
    </div>
  )
}

export function App({ onSignOut }: { onSignOut?: () => void }) {
  const [parts, go] = useRoute()
  const wide = useWide()
  const [leaving, setLeaving] = useState(false)
  const place = placeOf(parts[0])
  const agentId = parts[0] === 'agents' && parts[1] ? parts[1] : null
  const sessionKey = parts[0] === 'sessions' ? sessionKeyFromRoute(parts[1]) : null
  const [drawer, setDrawer] = useState(false)
  const status = useQuery('status', {})
  useEvents((e) => {
    if (!e || e.body.type.startsWith('inbox.') || e.body.type === 'queue.updated') status.reload()
    // the Mac app: a native notification for each new thing that needs you
    if (desktop && e?.body.type === 'inbox.created') {
      const it = e.body.item
      desktop.notify({ title: it.title, body: it.body.slice(0, 180), route: it.agentId ? `agents/${it.agentId}` : 'chats' })
    }
  })
  const needs = status.data?.inboxUnresolved ?? 0
  const servers = useServers()
  // the Dock badge counts both servers in the Mac app (the other one's count comes from its background watch)
  const badge = needs + (servers?.otherNeeds ?? 0)
  useEffect(() => desktop?.setBadge(badge), [badge])
  // `@local/…` / `@vm/…` routes switch servers first (main.tsx DesktopRoot handles them)
  useEffect(() => desktop?.onNavigate((r) => (r.startsWith('@') ? undefined : go(r))), [go])
  const serverName = (servers ? servers.entries.find((e) => e.id === servers.active)?.name : null) ?? loadServerInfo().serverName ?? 'Principia'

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
  else if (place === 'library') screen = <Library />
  else if (sessionKey) screen = <SessionDetail key={sessionKey} sessionKey={sessionKey} go={go} />
  else if (place === 'sessions') screen = <Sessions />
  else if (place === 'schedule') screen = <Schedule go={go} />
  else if (place === 'projects') screen = <Projects go={go} />
  else if (place === 'connections') screen = <Connections />
  // wide: the chats are in the sidebar, so home is a new one (#/inbox keeps the full list of what needs you)
  else if (wide && parts[0] !== 'inbox') screen = <NewChat go={go} />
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
        <span className="topbar-name">{serverName}</span>
      </header>
      {drawer ? <button type="button" className="scrim" aria-label="Close menu" onClick={() => setDrawer(false)} /> : null}
      <aside id="sidebar" className="sidebar" aria-label="Menu">
        <Sidebar place={place} needs={needs} wide={wide} agentId={agentId} onSignOut={onSignOut ? () => (setDrawer(false), setLeaving(true)) : undefined} onNavigate={() => setDrawer(false)} />
      </aside>
      <main id="main" className="main" tabIndex={-1}>
        {(status.errorCode === 'unauthorized' || status.errorCode === 'revoked') && onSignOut ? (
          <ErrorLine text="This browser's device token no longer works (revoked?). Sign out and pair again." />
        ) : null}
        {screen}
      </main>
      {leaving && onSignOut ? <SignOutDialog onClose={() => setLeaving(false)} onSignOut={onSignOut} /> : null}
    </div>
  )
}

/** First run: pair this browser with a pairing link from `principia device pair.start` (or paste a device token). */
export function Connect({ relayUrl, client, onToken }: { client: PrincipiaClient; relayUrl?: string; onToken: (token: string) => void }) {
  // the Mac app: a pairing link already on the clipboard fills itself in (and again whenever the window gets focus)
  const [uri, setUri] = useState(() => desktop?.clipboardPairLink() ?? '')
  const [name, setName] = useState(desktop ? 'Mac' : 'Browser')
  useEffect(() => {
    if (!desktop) return
    const onFocus = () => {
      const link = desktop?.clipboardPairLink()
      if (link) setUri((cur) => cur || link)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])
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
        Pair {desktop ? 'this Mac' : 'this browser'} with your VM: paste a pairing link. To get one, open Connections → Pair a new device on your phone or another paired device, or run <code>principia device pair start</code> on the VM.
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
      {relayUrl ? <GetVm relayUrl={relayUrl} /> : null}
      <LocalOffer />
    </main>
  )
}

/** The Mac app, not paired with the VM yet: agents can run on this Mac instead. */
function LocalOffer() {
  const servers = useServers()
  const [busy, setBusy] = useState(false)
  if (!servers?.setLocalEnabled) return null
  const on = servers.local?.enabled === true
  return (
    <div className="local-offer">
      <p className="muted small">Or run agents on this Mac, while it is on.</p>
      <Button
        disabled={busy}
        onClick={() => {
          setBusy(true)
          void (on ? Promise.resolve() : servers.setLocalEnabled!(true)).finally(() => {
            setBusy(false)
            servers.switchTo('local')
          })
        }}
      >
        {on ? 'Use This Mac' : 'Run agents on this Mac'}
      </Button>
    </div>
  )
}

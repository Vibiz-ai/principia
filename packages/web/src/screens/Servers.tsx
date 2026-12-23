/**
 * The Mac app's two servers on screen: the switcher at the top of the sidebar, Connections → Servers (with the
 * "Run agents on this Mac" switch), and the page shown while This Mac's server is starting or failed.
 */
import { useEffect, useRef, useState } from 'react'
import { useConnection } from '../lib/hooks.tsx'
import { MacSessionsStatus } from '../lib/macSessions.tsx'
import { useServers, type ServerEntry, type ServerId } from '../lib/servers.tsx'
import { ArchMark, Button, ChevronIcon, ErrorLine, Kicker, Switch, Tile, colors } from './kit.tsx'

const toneColor = (t: ServerEntry['tone']) => (t === 'ok' ? colors.ok : t === 'starting' ? colors.run : t === 'error' ? colors.fail : colors.ink)

/** The server name at the top of the sidebar; with servers to choose from it opens a list. */
export function ServerSwitcher() {
  const servers = useServers()
  const conn = useConnection()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', key)
    }
  }, [open])
  if (!servers) return null
  const current = servers.entries.find((e) => e.id === servers.active) ?? servers.entries[0]!
  const connText = conn === 'open' ? 'Online' : conn === 'connecting' ? 'Connecting…' : 'Offline · reconnecting'
  const pick = (id: ServerId) => {
    setOpen(false)
    if (id !== servers.active) servers.switchTo(id)
  }
  return (
    <div className="server switcher" ref={ref}>
      <button type="button" className="switcher-btn" aria-haspopup="menu" aria-expanded={open} aria-label={`Server: ${current.name}. Switch server`} onClick={() => setOpen((o) => !o)}>
        <ArchMark size={30} />
        <span className="server-text">
          <span className="server-name">{current.name}</span>
          <span className="server-conn" aria-live="polite">
            <Tile color={conn === 'open' ? colors.ok : conn === 'connecting' ? colors.run : colors.fail} running={conn === 'connecting'} size={7} />
            {connText}
          </span>
        </span>
        <span className="switcher-chev" aria-hidden="true">
          <ChevronIcon size={16} />
        </span>
      </button>
      {open ? (
        <div className="switcher-menu" role="menu" aria-label="Servers">
          {servers.entries.map((e) => (
            <button key={e.id} type="button" role="menuitemradio" aria-checked={e.id === servers.active} className={`switcher-item${e.id === servers.active ? ' on' : ''}`} onClick={() => pick(e.id)}>
              <Tile color={toneColor(e.tone)} running={e.tone === 'starting'} size={7} />
              <span className="switcher-item-text">
                <span className="switcher-item-name">{e.name}</span>
                <span className="switcher-item-sub">{e.detail}</span>
              </span>
              {e.id === servers.active ? <span aria-hidden="true">✓</span> : null}
            </button>
          ))}
          {servers.setLocalEnabled && !servers.local?.enabled ? (
            <a className="switcher-item switcher-add" href="#/connections" onClick={() => setOpen(false)}>
              Run agents on this Mac…
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Connections → Servers: where agents run. */
export function ServersSection() {
  const servers = useServers()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!servers) return null
  const l = servers.local
  const toggle = async (on: boolean) => {
    if (!servers.setLocalEnabled) return
    setBusy(true)
    setError(null)
    try {
      await servers.setLocalEnabled(on)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-labelledby="k-servers">
      <Kicker id="k-servers" text="Servers" />
      <p className="muted small">Where agents run. Switch here or with the name at the top of the sidebar; each server keeps its own agents, projects and schedule.</p>
      <ErrorLine text={error} onClose={() => setError(null)} />
      <ul className="rows">
        {servers.entries.map((e) => (
          <li key={e.id} className="row" aria-label={e.name}>
            <Tile color={toneColor(e.tone)} running={e.tone === 'starting'} />
            <div className="row-text">
              <h3 className="row-title">
                {e.name}
                {e.id === servers.active ? <span className="muted small"> · on screen</span> : null}
              </h3>
              <span className="row-sub small clip">{e.detail}</span>
            </div>
            {e.id !== servers.active ? (
              <Button small onClick={() => servers.switchTo(e.id)} disabled={e.id === 'local' && l?.status !== 'running'}>
                Switch
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <MacSessionsStatus />
      {servers.setLocalEnabled ? (
        <div className="row local-toggle">
          <div className="row-text">
            <h3 className="row-title" id="local-toggle-label">
              Run agents on this Mac
            </h3>
            <span className="row-sub small">
              {l?.enabled
                ? l.status === 'running'
                  ? `This Mac's own server runs while the app is open (agents that are still working keep running after you quit).`
                  : l.status === 'error'
                    ? 'It did not start; see the log below.'
                    : 'Starting…'
                : 'Starts a Principia server on this Mac, as you, with your claude, codex and gh. Off by default.'}
            </span>
            {l?.enabled ? (
              <span className="row-sub small faint clip">
                Log: <span className="mono">{l.logFile}</span>
                {l.cliShim ? (
                  <>
                    {' · '}CLI: <span className="mono">{l.cliShim}</span>
                  </>
                ) : null}
              </span>
            ) : null}
          </div>
          <Switch label="Run agents on this Mac" checked={l?.enabled === true} disabled={busy || l?.status === 'starting' || l?.status === 'stopping'} onChange={(v) => void toggle(v)} />
        </div>
      ) : null}
      {l?.enabled && l.status === 'error' ? <ErrorLine text={l.error} /> : null}
    </section>
  )
}

/** On screen instead of the app while This Mac's server is starting, stopped or failed. */
export function LocalWaiting() {
  const servers = useServers()
  const l = servers?.local
  const starting = l?.status === 'starting' || l?.status === 'stopping'
  return (
    <main className="connect" aria-busy={starting}>
      <ArchMark size={52} />
      <h1 className="display">This Mac</h1>
      <p className="soft" role="status" aria-live="polite">
        {starting ? 'Starting the server on this Mac…' : l?.status === 'error' ? 'The server on this Mac did not start.' : 'The server on this Mac is off.'}
      </p>
      {l?.status === 'error' ? <pre className="log-tail">{l.error}</pre> : null}
      {l?.logFile ? (
        <p className="muted small">
          Log: <span className="mono">{l.logFile}</span>
        </p>
      ) : null}
      <div className="actions">
        {!starting && servers?.setLocalEnabled ? (
          <Button kind="primary" onClick={() => void servers.setLocalEnabled?.(true)}>
            {l?.status === 'error' ? 'Try again' : 'Start it'}
          </Button>
        ) : null}
        <Button onClick={() => servers?.switchTo('vm')}>Use the VM</Button>
      </div>
    </main>
  )
}

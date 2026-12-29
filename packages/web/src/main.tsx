import { StrictMode, useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { createHttpClient, newIdempotencyKey, type PrincipiaClient } from './lib/client.ts'
import { ClientProvider } from './lib/hooks.tsx'
import { clearToken, loadToken, saveToken } from './lib/pairing.ts'
import { clearRelaySession, createGuestRelayClient, createRelayClient, createUnpairedRelayClient, detectHost, loadRelaySession, type AppHost, type RelaySession } from './lib/relay.ts'
import type { GuestLink } from './lib/guest.ts'
import { desktop, type DesktopBridge, type LocalServerState } from './lib/desktop.ts'
import { MacSessionSync } from './lib/macSessions.tsx'
import { chooseActive, LOCAL_NAME, loadActive, parseServerRoute, saveActive, serverEntries, ServersContext, type ServerId, type ServersApi } from './lib/servers.tsx'
import { Connect } from './screens/Connect.tsx'
import { GuestView } from './screens/Guest.tsx'
import { parseGuestLink } from './lib/guest.ts'
import { LocalWaiting } from './screens/Servers.tsx'
import { clearServerInfo, saveServerInfo, setServerInfoScope, vmServerName } from './screens/serverInfo.ts'
import './styles.css'

/**
 * Makes a client for as long as the component lives (and for each change of `key`), closing it on the way out.
 * Made in an effect, not a memo, so StrictMode's mount-unmount-mount gets a fresh live client, not a closed one.
 */
function useOwnedClient(make: () => PrincipiaClient, key: unknown): PrincipiaClient | null {
  const [owned, setOwned] = useState<{ key: unknown; client: PrincipiaClient } | null>(null)
  useEffect(() => {
    const c = make()
    setOwned({ key, client: c })
    return () => c.stream.close()
  }, [key])
  // a client made for an earlier key (e.g. before the page knew the relay served it) is never handed out
  return owned && owned.key === key ? owned.client : null
}

/** principiad serves this page (same origin as /v1/cmd and /v1/stream): plain HTTP with the device token. */
function DirectRoot() {
  const [token, setToken] = useState<string | null>(() => loadToken())
  // no stream until paired
  const client = useOwnedClient(() => createHttpClient({ token, live: token !== null }), token)
  if (!client) return null
  if (!token) {
    return (
      <Connect
        client={client}
        onToken={(t) => {
          saveToken(t)
          setToken(t)
        }}
      />
    )
  }
  return (
    <ClientProvider client={client}>
      <App
        onSignOut={() => {
          clearToken()
          clearServerInfo()
          setToken(null)
        }}
      />
    </ClientProvider>
  )
}

/**
 * The relay serves this page (no Tailscale on this machine): everything goes through the E2E tunnel to principiad,
 * dialed at this page's own origin. Pairing goes through the relay too (Connect -> pairBrowser sees `via: relay`).
 */
function RelayRoot({ onPaired }: { onPaired?: (paired: boolean) => void } = {}) {
  const relayUrl = desktop?.relayUrl ?? globalThis.location.origin
  const [session, setSession] = useState<RelaySession | null>(() => loadRelaySession())
  useEffect(() => onPaired?.(session !== null), [session])
  const client = useOwnedClient(() => (session ? createRelayClient({ ...session, relayUrl }) : createUnpairedRelayClient(relayUrl)), session)
  if (!client) return null
  if (!session) {
    // pairBrowser already stored the session; the token is not needed over the relay and is not kept
    return <Connect client={client} relayUrl={relayUrl} onToken={() => setSession(loadRelaySession())} />
  }
  return (
    <ClientProvider client={client}>
      <App
        onSignOut={() => {
          // best effort (3 s at most): tell the server to forget this browser, then drop its key
          const revoke = client.cmd('device.revoke', { deviceId: session.deviceId }, { idempotencyKey: newIdempotencyKey() })
          void Promise.race([revoke, new Promise((r) => setTimeout(r, 3000))])
            .catch(() => {})
            .finally(() => {
              clearRelaySession()
              setSession(null)
            })
        }}
      />
    </ClientProvider>
  )
}

/** "This Mac": the app's own principiad, straight over http://127.0.0.1:<port> with the app's device token. */
function LocalRoot({ bridge, state }: { bridge: DesktopBridge; state: LocalServerState | null }) {
  const url = state?.status === 'running' ? state.url : null
  const token = url ? (bridge.local?.token() ?? null) : null
  const key = url && token ? `${url}|${token}` : null
  const client = useOwnedClient(() => createHttpClient({ baseUrl: url ?? '', token, live: key !== null }), key)
  useEffect(() => {
    if (key) saveServerInfo({ serverName: LOCAL_NAME, relayUrl: null, tailnetUrl: null, deviceId: state?.deviceId ?? null })
  }, [key, state?.deviceId])
  if (!key) return <LocalWaiting />
  if (!client) return null
  return (
    <ClientProvider client={client}>
      <App />
    </ClientProvider>
  )
}

/**
 * The server not on screen, watched in the background: a native notification for each new thing that needs the
 * owner there (clicking it switches servers), and its count for the Dock badge.
 */
function BackgroundWatch({ bridge, server, vmPaired, local, onNeeds }: { bridge: DesktopBridge; server: ServerId; vmPaired: boolean; local: LocalServerState | null; onNeeds: (n: number) => void }) {
  const session = server === 'vm' && vmPaired ? loadRelaySession() : null
  const url = server === 'local' && local?.status === 'running' ? local.url : null
  const token = url ? (bridge.local?.token() ?? null) : null
  const key = session ? `vm:${session.deviceId}` : url && token ? `local:${url}|${token}` : null
  useEffect(() => {
    onNeeds(0)
    if (!key) return
    const c = session ? createRelayClient({ ...session, relayUrl: bridge.relayUrl }) : createHttpClient({ baseUrl: url!, token, live: true })
    const name = server === 'vm' ? (vmServerName() ?? 'VM') : LOCAL_NAME
    let live = true
    const refresh = () =>
      void c
        .cmd('status', {})
        .then((r) => {
          if (live && r.status === 'ok') onNeeds(r.result.inboxUnresolved)
        })
        .catch(() => {})
    refresh()
    const timer = setInterval(refresh, 60_000)
    const off = c.stream.onEvent((e) => {
      if (e.body.type === 'inbox.created') {
        const it = e.body.item
        bridge.notify({ title: `${name}: ${it.title}`, body: it.body.slice(0, 180), route: `@${server}/${it.agentId ? `agents/${it.agentId}` : ''}` })
      }
      if (e.body.type.startsWith('inbox.')) refresh()
    })
    return () => {
      live = false
      clearInterval(timer)
      off()
      c.stream.close()
    }
  }, [key])
  return null
}

/** The Mac app: the VM (relay) and, when turned on, This Mac; the owner switches between them. */
function DesktopRoot({ bridge }: { bridge: DesktopBridge }) {
  const [local, setLocal] = useState<LocalServerState | null>(() => bridge.local?.state() ?? null)
  useEffect(() => bridge.local?.onState(setLocal), [])
  const [vmPaired, setVmPaired] = useState(() => loadRelaySession() !== null)
  const [saved, setSaved] = useState(() => loadActive(bridge.store))
  const [otherNeeds, setOtherNeeds] = useState(0)
  const active = chooseActive(saved, { vmPaired, local })
  // each server keeps its own name/device info; set before the App below renders
  setServerInfoScope(active)
  const switchTo = useCallback((id: ServerId) => {
    saveActive(bridge.store, id)
    setSaved(id)
  }, [])
  useEffect(
    () =>
      bridge.onNavigate((r) => {
        const p = parseServerRoute(r)
        if (!p) return
        switchTo(p.server)
        globalThis.location.hash = `#/${p.route}`
      }),
    [switchTo],
  )
  const setLocalEnabled = bridge.local
    ? async (on: boolean) => {
        const st = (await bridge.local!.setEnabled(on)) as LocalServerState | null
        if (st) setLocal(st)
        if (!on && active === 'local') switchTo('vm')
      }
    : null
  const api = useMemo<ServersApi>(
    () => ({ entries: serverEntries({ vmName: vmServerName(), vmPaired, local }), active, switchTo, local, setLocalEnabled, otherNeeds }),
    [vmPaired, local, active, otherNeeds],
  )
  return (
    <ServersContext.Provider value={api}>
      {active === 'local' ? <LocalRoot key="local" bridge={bridge} state={local} /> : <RelayRoot key="vm" onPaired={setVmPaired} />}
      <BackgroundWatch bridge={bridge} server={active === 'local' ? 'vm' : 'local'} vmPaired={vmPaired} local={local} onNeeds={setOtherNeeds} />
      <MacSessionSync vmPaired={vmPaired} />
    </ServersContext.Provider>
  )
}

function Root() {
  // a stored relay session means the relay served us before: no need to ask
  const [host, setHost] = useState<AppHost | null>(() => (desktop || loadRelaySession() ? 'relay' : null))
  useEffect(() => {
    if (host) return
    let live = true
    void detectHost().then((h) => live && setHost(h))
    return () => {
      live = false
    }
  }, [host])
  if (!host) return null
  if (desktop) return <DesktopRoot bridge={desktop} />
  return host === 'relay' ? <RelayRoot /> : <DirectRoot />
}

/**
 * A share link: only that share's token, never the owner's saved one, and never stored. The direct shape talks to
 * principiad on this origin; the relay shape goes through the E2E tunnel when the relay served this page (and
 * straight to principiad with the same token when principiad did).
 */
function Guest({ link }: { link: GuestLink }) {
  const [host, setHost] = useState<AppHost | null>(() => (link.relay ? null : 'principiad'))
  useEffect(() => {
    if (host) return
    let live = true
    void detectHost().then((h) => live && setHost(h))
    return () => {
      live = false
    }
  }, [host])
  const relay = host === 'relay' && link.relay ? link.relay : null
  const client = useOwnedClient(
    () => (relay ? createGuestRelayClient({ ...link, relay }, globalThis.location.origin) : createHttpClient({ token: link.token, live: host === 'principiad' })),
    `${host}|${link.token}`,
  )
  if (!host || !client) return null
  return (
    <ClientProvider client={client}>
      <GuestView />
    </ClientProvider>
  )
}

const guest = parseGuestLink(globalThis.location)
createRoot(document.getElementById('root')!).render(<StrictMode>{guest ? <Guest link={guest} /> : <Root />}</StrictMode>)

import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App, Connect } from './App.tsx'
import { createHttpClient, newIdempotencyKey, type PrincipiaClient } from './lib/client.ts'
import { ClientProvider } from './lib/hooks.tsx'
import { clearToken, loadToken, saveToken } from './lib/pairing.ts'
import { clearRelaySession, createRelayClient, createUnpairedRelayClient, detectHost, loadRelaySession, type AppHost, type RelaySession } from './lib/relay.ts'
import { GuestView, parseGuestLink } from './screens/Guest.tsx'
import { clearServerInfo } from './screens/serverInfo.ts'
import './styles.css'

/**
 * Makes a client for as long as the component lives (and for each change of `key`), closing it on the way out.
 * Made in an effect, not a memo, so StrictMode's mount-unmount-mount gets a fresh live client, not a closed one.
 */
function useOwnedClient(make: () => PrincipiaClient, key: unknown): PrincipiaClient | null {
  const [client, setClient] = useState<PrincipiaClient | null>(null)
  useEffect(() => {
    const c = make()
    setClient(c)
    return () => c.stream.close()
  }, [key])
  return client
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
function RelayRoot() {
  const relayUrl = globalThis.location.origin
  const [session, setSession] = useState<RelaySession | null>(() => loadRelaySession())
  const client = useOwnedClient(() => (session ? createRelayClient({ ...session, relayUrl }) : createUnpairedRelayClient(relayUrl)), session)
  if (!client) return null
  if (!session) {
    // pairBrowser already stored the session; the token is not needed over the relay and is not kept
    return <Connect client={client} onToken={() => setSession(loadRelaySession())} />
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

function Root() {
  // a stored relay session means the relay served us before: no need to ask
  const [host, setHost] = useState<AppHost | null>(() => (loadRelaySession() ? 'relay' : null))
  useEffect(() => {
    if (host) return
    let live = true
    void detectHost().then((h) => live && setHost(h))
    return () => {
      live = false
    }
  }, [host])
  if (!host) return null
  return host === 'relay' ? <RelayRoot /> : <DirectRoot />
}

/** A share link (/guest/s/<id>#<token>): only that share's token, never the owner's saved one, and never stored. */
function Guest({ token }: { token: string }) {
  const client = useOwnedClient(() => createHttpClient({ token, live: true }), token)
  if (!client) return null
  return (
    <ClientProvider client={client}>
      <GuestView />
    </ClientProvider>
  )
}

const guest = parseGuestLink(globalThis.location)
createRoot(document.getElementById('root')!).render(<StrictMode>{guest ? <Guest token={guest.token} /> : <Root />}</StrictMode>)

import { StrictMode, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App, Connect } from './App.tsx'
import { createHttpClient } from './lib/client.ts'
import { ClientProvider } from './lib/hooks.tsx'
import { clearToken, loadToken, saveToken } from './lib/pairing.ts'
import { GuestView, parseGuestLink } from './screens/Guest.tsx'
import './styles.css'

function Root() {
  const [token, setToken] = useState<string | null>(() => loadToken())
  // same origin: principiad serves this app next to /v1/cmd and /v1/stream; no stream until paired
  const client = useMemo(() => createHttpClient({ token, live: token !== null }), [token])
  useEffect(() => () => client.stream.close(), [client])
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
          setToken(null)
        }}
      />
    </ClientProvider>
  )
}

/** A share link (/guest/s/<id>#<token>): only that share's token, never the owner's saved one, and never stored. */
function Guest({ token }: { token: string }) {
  const client = useMemo(() => createHttpClient({ token, live: true }), [token])
  useEffect(() => () => client.stream.close(), [client])
  return (
    <ClientProvider client={client}>
      <GuestView />
    </ClientProvider>
  )
}

const guest = parseGuestLink(globalThis.location)
createRoot(document.getElementById('root')!).render(<StrictMode>{guest ? <Guest token={guest.token} /> : <Root />}</StrictMode>)

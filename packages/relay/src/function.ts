/**
 * Entry for function hosting (thelastapi): `export default app`, no listen(). Push + mailbox + the purge cron only;
 * WebSockets do not run there, so the tunnel needs the long-running server (main.ts) on a host that runs servers.
 * The store is created once per instance (Postgres from DATABASE_URL) and migrated on first use.
 */
import { Hono } from 'hono'
import { createRelayApp } from './app.ts'
import { apnsConfigFromEnv, apnsSender } from './apns.ts'
import { pushRouter } from './push.ts'
import { storeFromEnv, type RelayStore } from './store.ts'

let ready: Promise<ReturnType<typeof createRelayApp>> | null = null
function relayApp() {
  ready ??= storeFromEnv().then((store: RelayStore) =>
    createRelayApp({
      store,
      push: pushRouter({ apns: apnsSender({ config: apnsConfigFromEnv(), log: (m) => console.log(`[relay] ${m}`) }) }),
      ...(process.env.CRON_SECRET ? { cronSecret: process.env.CRON_SECRET } : {}),
    }),
  )
  ready.catch(() => (ready = null))
  return ready
}

const app = new Hono()
app.all('*', async (c) => (await relayApp()).fetch(c.req.raw))
export default app

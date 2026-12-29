/**
 * Entry for a host that runs servers: `node src/main.ts` (Node 22.18+, TypeScript from source).
 * Env: PORT (default 8080), HOST (default 0.0.0.0), DATABASE_URL (Postgres; else RELAY_SQLITE_PATH or in-memory
 * SQLite), APNS_KEY_P8 + APNS_KEY_ID (+ APNS_TEAM_ID, APNS_TOPIC, APNS_ENV; see apns.ts; without a key pushes fail
 * softly), CRON_SECRET (optional, enables GET /v1/cron/purge), RELAY_TRUST_PROXY=1
 * behind a proxy that appends the client address to X-Forwarded-For (Cloud Run): per-address caps use that address.
 * RELAY_WEB_DIR (optional): the built web client (packages/web/dist) to serve at `/` (the image sets /app/web).
 * RELAY_VMS (optional): the VMs whose size the app may change, see vms.ts.
 */
import type { IncomingMessage } from 'node:http'
import { apnsConfigFromEnv, apnsSender } from './apns.ts'
import { pushRouter } from './push.ts'
import { startRelay } from './server.ts'
import { storeFromEnv } from './store.ts'
import { computeEngine, Vms, vmsFromEnv } from './vms.ts'

/** The address the proxy saw: the LAST X-Forwarded-For entry (earlier ones are whatever the client sent). */
function forwardedFor(req: IncomingMessage): string {
  const h = req.headers['x-forwarded-for']
  const v = (Array.isArray(h) ? h.join(',') : (h ?? '')).split(',').map((x) => x.trim()).filter(Boolean)
  return v[v.length - 1] ?? req.socket.remoteAddress ?? ''
}

const store = await storeFromEnv()
const places = vmsFromEnv(process.env.RELAY_VMS)
const relay = await startRelay({
  store,
  push: pushRouter({ apns: apnsSender({ config: apnsConfigFromEnv(), log: (m) => console.log(`[relay] ${m}`) }) }),
  port: Number(process.env.PORT ?? 8080),
  hostname: process.env.HOST ?? '0.0.0.0',
  ...(process.env.CRON_SECRET ? { cronSecret: process.env.CRON_SECRET } : {}),
  ...(process.env.RELAY_TRUST_PROXY === '1' ? { clientIp: forwardedFor } : {}),
  ...(process.env.K_REVISION ? { revision: process.env.K_REVISION } : {}),
  ...(process.env.RELAY_WEB_DIR ? { webDir: process.env.RELAY_WEB_DIR } : {}),
  ...(places.size ? { vms: new Vms({ store, places, cloud: computeEngine(), log: (m) => console.log(`[relay] ${m}`) }) } : {}),
  log: (m) => console.log(`[relay] ${m}`),
})
console.log(`[relay] listening on :${relay.port} (${store.db.dialect})${process.env.RELAY_WEB_DIR ? `, web client from ${process.env.RELAY_WEB_DIR}` : ''}`)

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    await relay.close()
    await store.db.close()
    process.exit(0)
  })
}

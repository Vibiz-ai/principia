/**
 * Entry for a host that runs servers: `node src/main.ts` (Node 22.18+, TypeScript from source).
 * Env: PORT (default 8080), HOST (default 0.0.0.0), DATABASE_URL (Postgres; else RELAY_SQLITE_PATH or in-memory
 * SQLite), EXPO_ACCESS_TOKEN (optional), CRON_SECRET (optional, enables GET /v1/cron/purge).
 */
import { expoPushSender } from './push.ts'
import { startRelay } from './server.ts'
import { storeFromEnv } from './store.ts'

const store = await storeFromEnv()
const relay = await startRelay({
  store,
  push: expoPushSender(process.env.EXPO_ACCESS_TOKEN ? { accessToken: process.env.EXPO_ACCESS_TOKEN } : {}),
  port: Number(process.env.PORT ?? 8080),
  hostname: process.env.HOST ?? '0.0.0.0',
  ...(process.env.CRON_SECRET ? { cronSecret: process.env.CRON_SECRET } : {}),
  log: (m) => console.log(`[relay] ${m}`),
})
console.log(`[relay] listening on :${relay.port} (${store.db.dialect})`)

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    await relay.close()
    await store.db.close()
    process.exit(0)
  })
}

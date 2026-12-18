#!/usr/bin/env node
/** principiad: run under systemd (systemd/principiad.service). Config comes from PRINCIPIA_* env vars (config.ts). */
import { loadConfig } from './config.ts'
import { SocketDaemonClient } from './daemon/socket.ts'
import type { ImporterApi } from './plugins.ts'
import { createPrincipiad } from './server.ts'

async function loadImporter(): Promise<ImporterApi | null> {
  // optional: @principia/importer, when installed next to principiad
  const name = '@principia/importer'
  try {
    const m = (await import(name)) as Partial<ImporterApi>
    return typeof m.plan === 'function' && typeof m.disableV1Schedule === 'function' ? (m as ImporterApi) : null
  } catch {
    return null
  }
}

const config = loadConfig()
const daemon = new SocketDaemonClient(config.daemonSocketPath)
const server = await createPrincipiad({
  config,
  daemon,
  importer: await loadImporter(),
  defaultHiveDbPath: process.env.PRINCIPIA_V1_HIVE_DB ?? null,
})
await server.listen()

let closing = false
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (closing) return
    closing = true
    // agents keep running in the session daemon; principiad re-attaches on its next start
    void server.close().then(() => process.exit(0))
  })
}

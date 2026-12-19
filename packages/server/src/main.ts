#!/usr/bin/env node
/**
 * principiad: run under systemd (systemd/principiad.service). Config comes from PRINCIPIA_* env vars (config.ts).
 * Real parts only: the session daemon through @principia/daemon's client, People (identity, contacts, peer messages
 * through the relay, sandboxed requests, shares, push), the v1 importer, and the web client from packages/web/dist.
 */
import { loadConfig } from './config.ts'
import { PackagedDaemonClient } from './daemon/packaged.ts'
import { createImporter } from './importer.ts'
import { wirePeople } from './people-wiring.ts'
import { createPrincipiad } from './server.ts'

const env = process.env
const config = loadConfig()
const daemon = new PackagedDaemonClient({ runDir: config.runDir, socketPath: config.daemonSocketPath })
await daemon.ready
const list = (v: string | undefined): string[] => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : [])
const server = await createPrincipiad({
  config,
  daemon,
  importer: createImporter(),
  people: wirePeople({
    sandbox: {
      bwrapPath: env.PRINCIPIA_BWRAP ?? null,
      cliFile: env.PRINCIPIA_SANDBOX_CLI ?? config.claudeBin,
      cliArgs: [],
      // the CLI's install dir and what `principia hook` needs (node, the CLI package), read-only inside the sandbox
      roBinds: list(env.PRINCIPIA_SANDBOX_RO_BINDS),
      modelEnvKeys: list(env.PRINCIPIA_SANDBOX_MODEL_KEYS ?? 'ANTHROPIC_API_KEY'),
    },
    // guests have no Tailscale: with a relay, links go through it (the relay serves the web client); a tailnet URL is
    // the base only on a server without a relay; PRINCIPIA_SHARE_BASE (a public principiad address) always wins
    shareBase: env.PRINCIPIA_SHARE_BASE ?? (!config.relayUrl && config.tailnetUrl ? `${config.tailnetUrl.replace(/\/$/, '')}/guest` : null),
  }),
  defaultHiveDbPath: env.PRINCIPIA_V1_HIVE_DB ?? null,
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

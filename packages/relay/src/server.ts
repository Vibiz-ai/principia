/**
 * The whole relay in one long-running Node process: Hono over node:http for push + mailbox, the ws tunnel hub on the
 * same port, and an hourly retention purge. This is the shape that needs a host which runs servers (see README).
 */
import type { Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { serve } from '@hono/node-server'
import { createRelayApp } from './app.ts'
import type { PushSender } from './push.ts'
import type { RelayStore } from './store.ts'
import type { Vms } from './vms.ts'
import { TunnelHub } from './tunnel.ts'

export interface RelayServerOptions {
  store: RelayStore
  push: PushSender
  port?: number
  hostname?: string
  now?: () => number
  cronSecret?: string
  purgeEveryMs?: number
  log?: (msg: string) => void
  maxPhonesPerServer?: number
  maxPhonesPerIp?: number
  phoneHandshakeMs?: number
  phoneAuthMs?: number
  maxPendingPerIp?: number
  maxPhonesPerDevice?: number
  clientIp?: (req: import('node:http').IncomingMessage) => string
  /** this deployment's revision (Cloud Run sets K_REVISION) */
  revision?: string
  /** the built web client to serve at `/` (RELAY_WEB_DIR) */
  webDir?: string
  vms?: Vms
}

export interface RunningRelay {
  port: number
  hub: TunnelHub
  http: HttpServer
  close(): Promise<void>
}

export async function startRelay(opts: RelayServerOptions): Promise<RunningRelay> {
  const app = createRelayApp(opts)
  const hub = new TunnelHub(opts)
  const http = await new Promise<HttpServer>((resolve) => {
    const s = serve({ fetch: app.fetch, port: opts.port ?? 0, hostname: opts.hostname ?? '127.0.0.1' }, () => resolve(s as HttpServer)) as HttpServer
  })
  hub.attach(http)
  const now = opts.now ?? Date.now
  const purge = setInterval(() => {
    opts.store.purge(now()).catch((e: Error) => opts.log?.(`purge failed: ${e.message}`))
  }, opts.purgeEveryMs ?? 3_600_000)
  purge.unref()
  opts.vms?.resume().catch((e: Error) => opts.log?.(`vm jobs: ${e.message}`))
  return {
    port: (http.address() as AddressInfo).port,
    hub,
    http,
    async close() {
      clearInterval(purge)
      hub.close()
      await new Promise<void>((resolve) => http.close(() => resolve()))
      http.closeAllConnections?.()
    },
  }
}

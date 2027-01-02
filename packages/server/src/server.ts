/** Wires principiad together: database, services, dispatcher, HTTP/WS on TCP and the unix socket, and the tickers. */
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { PrincipiaError } from '@principia/protocol'
import { Agents } from './agents.ts'
import { Approvals } from './approvals.ts'
import type { Caller, CallerRef } from './auth.ts'
import { Backups } from './backups.ts'
import { Connectors, type WebFetch } from './connectors.ts'
import type { Config } from './config.ts'
import type { Core } from './core.ts'
import type { DaemonClient } from './daemon/types.ts'
import { Db } from './db.ts'
import { Devices } from './devices.ts'
import { Dispatcher } from './dispatch.ts'
import { diskUsedPct } from './disk.ts'
import { EventBus } from './events.ts'
import { buildHandlers, type Services } from './handlers.ts'
import { buildApp, type Transport } from './http.ts'
import { Inbox } from './inbox.ts'
import { Laters } from './laters.ts'
import { Library } from './library.ts'
import { ensurePrivateDir, isOwnerToken, removeOwnerToken, writeOwnerToken } from './local-auth.ts'
import { ClientLog } from './client-log.ts'
import { createLogger, type Level } from './log.ts'
import type { ImporterApi, PeopleApi } from './plugins.ts'
import { type FetchLike, RelayClient } from './relay-client.ts'
import { Projects } from './projects.ts'
import { Queue } from './queue.ts'
import { Redactor } from './redact.ts'
import { Routines } from './routines.ts'
import { Sessions } from './sessions/index.ts'
import { type RuntimeExec, Runtimes, systemRuntimeExec } from './runtimes.ts'
import { Stream } from './stream.ts'
import { GitHubRepos } from './github.ts'
import { Images } from './images.ts'
import { Voice, voiceEngines } from './voice.ts'
import { type LoginExec, Logins, systemLoginExec } from './logins.ts'
import { Terminals } from './terminals.ts'
import { RelayTunnel } from './tunnel.ts'
import { type Clock, systemClock } from './util.ts'
import { Worktrees } from './worktrees.ts'

export const VERSION = '2.0.0-dev'
/** how often the scheduler, limits, expiries and backups are looked at */
export const TICK_MS = 15_000
/** longest a request may stay open: PERMISSION_HOOK_WAIT_S / agent.wait's 600 s plus margin */
const LONG_POLL_MS = 660_000
const TAILNET_RETRY_MS = 5_000
/** how long one tick waits for the relay mailbox poll */
const POLL_WAIT_MS = 5_000

export interface PrincipiadOptions {
  config: Config
  daemon: DaemonClient
  clock?: Clock
  rng?: () => number
  importer?: ImporterApi | null
  /** People (invites, contacts, peers, shares, push) get the services to build on (approvals, sandboxed launches) */
  people?: ((services: Services) => PeopleApi) | null
  runtimeExec?: RuntimeExec
  /** how logins run their CLIs (tests pass a fake) */
  loginExec?: LoginExec
  /** tests answer for the relay */
  relayFetch?: FetchLike
  /** tests answer for the connected apps */
  connectorFetch?: WebFetch
  /** tests: a transcriber double */
  voice?: Voice
  diskUsedPct?: (path: string) => number
  logLevel?: Level
  logWrite?: (line: string) => void
  defaultHiveDbPath?: string | null
}

export interface Principiad {
  core: Core
  services: Services
  dispatcher: Dispatcher
  stream: Stream
  app(transport: Transport): ReturnType<typeof buildApp>
  /** the unix socket's current owner token (null before listen()) */
  ownerToken(): string | null
  resolveBearer(token: string): Caller
  /** one pass of every periodic job (tests call it with a fake clock) */
  tick(now?: number): Promise<void>
  listen(): Promise<{ port: number }>
  close(): Promise<void>
  /** the outbound relay tunnel (phones through the relay), when a relay is configured */
  tunnel: RelayTunnel | null
}

export async function createPrincipiad(o: PrincipiadOptions): Promise<Principiad> {
  const { config } = o
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
  const clock = o.clock ?? systemClock
  const db = new Db(join(config.dataDir, 'principia.db'))
  const redactor = new Redactor()
  const log = createLogger(redactor, { level: o.logLevel ?? 'info', ...(o.logWrite ? { write: o.logWrite } : {}) })
  const bus = new EventBus(db, clock)
  const core: Core = { db, clock, bus, log, redactor, config, rng: o.rng ?? Math.random }

  // calls that were running when principiad died: forget them so a retry with the same key runs again
  db.run(`DELETE FROM idempotency WHERE status = 'running'`)
  // held calls approved but never run (principiad stopped between the decision and the run): answer them honestly
  db.run(
    `UPDATE idempotency SET status = 'done', response = :r
     WHERE status = 'pending' AND response IS NULL AND approval_id IN (SELECT id FROM approvals WHERE status = 'approved')`,
    { r: JSON.stringify({ status: 'error', error: { code: 'conflict', message: 'approved, but the server restarted before it ran; nothing was done', hint: 'call again with a new idempotency key' } }) },
  )

  const inbox = new Inbox(core)
  const devices = new Devices(core)
  const approvals = new Approvals(core, inbox, devices)
  const queue = new Queue(core)
  const projects = new Projects(core)
  const worktrees = new Worktrees(core, projects)
  const connectors = new Connectors(core, o.connectorFetch)
  const agents = new Agents(core, { daemon: o.daemon, projects, worktrees, inbox, approvals, queue, connectors, diskUsedPct: o.diskUsedPct ?? diskUsedPct })
  const routines = new Routines(core, { agents, projects, queue, inbox })
  const backups = new Backups(core, inbox)
  const laters = new Laters(core, { agents, inbox })
  const library = new Library(core)
  const sessions = new Sessions(core, { agents, projects, devices })
  const runtimes = new Runtimes(core, queue, o.runtimeExec ?? systemRuntimeExec)
  const terminals = new Terminals(bus)
  const logins = new Logins(core, { claude: core.config.claudeBin, codex: core.config.codexBin, gh: core.config.ghBin, vibiz: core.config.vibizBin }, o.loginExec)
  const github = new GitHubRepos(o.loginExec ?? systemLoginExec, core.config.ghBin, () => clock.now())
  const voice = o.voice ?? new Voice(voiceEngines(core.config), (m, e) => log.warn(m, e))
  const startedAt = clock.now()
  const { relayUrl, serverId } = devices.identity()

  const relay = relayUrl ? new RelayClient({ relayUrl, signer: devices.keyPairs().sign, serverId, ...(o.relayFetch ? { fetchImpl: o.relayFetch } : {}) }) : null
  connectors.wire(serverId, relay && relayUrl ? { url: relayUrl, answer: (state) => relay.oauthAnswer(state) } : null)

  const services: Services = {
    core,
    daemon: o.daemon,
    projects,
    worktrees,
    agents,
    approvals,
    inbox,
    queue,
    routines,
    laters,
    library,
    sessions,
    devices,
    backups,
    runtimes,
    terminals,
    logins,
    github,
    voice,
    images: new Images(core.config.imagesDir),
    clientLog: new ClientLog(core.config.dataDir, redactor),
    relay,
    connectors,
    importer: o.importer ?? null,
    people: null,
    startedAt,
    version: VERSION,
    defaultHiveDbPath: o.defaultHiveDbPath ?? null,
  }

  if (o.people) services.people = o.people(services)

  const resolveBearer = (token: string): Caller => {
    const d = devices.byToken(token)
    if (d === 'revoked') throw new PrincipiaError('revoked', 'this device was revoked')
    if (d) return { kind: 'owner', deviceId: d.id }
    const a = agents.byToken(token)
    if (a) {
      if ((a.state === 'done' || a.state === 'failed') && !a.procId) throw new PrincipiaError('revoked', 'this agent has ended')
      return { kind: 'agent', agent: a }
    }
    const share = services.people?.shareByToken(token) ?? null
    if (share === 'revoked') throw new PrincipiaError('revoked', 'this share was revoked')
    if (share) return { kind: 'guest', share }
    throw new PrincipiaError('unauthorized', 'unknown token')
  }

  const resolveRef = (r: CallerRef): Caller => {
    switch (r.kind) {
      case 'owner':
        return { kind: 'owner', deviceId: r.deviceId }
      case 'agent':
        return { kind: 'agent', agent: agents.get(r.agentId) }
      case 'public':
        return { kind: 'public' }
      case 'guest':
        throw new PrincipiaError('forbidden', 'guest calls are never held for approval')
    }
  }

  // the unix socket's owner token: issued at listen(), checked on the socket only (local-auth.ts)
  let ownerToken: string | null = null
  const ownerCheck = (t: string | null): boolean => isOwnerToken(ownerToken, t)
  const dispatcher = new Dispatcher(core, { handlers: buildHandlers(services), approvals, agents, queue, resolveRef })
  const stream = new Stream({ core, agents, daemon: o.daemon, terminals, serverId: () => devices.identity().serverId, resolveBearer, isOwnerToken: ownerCheck })
  const httpDeps = { dispatcher, agents, connectors, log, resolveBearer, isOwnerToken: ownerCheck, webDir: config.webDir, corsOrigins: config.corsOrigins }
  const tunnel = config.relayUrl
    ? new RelayTunnel({ core, devices, dispatcher, stream, relayUrl: config.relayUrl, keys: devices.keyPairs(), guests: services.people?.guestRelays ?? null })
    : null
  // a revoked device / share / contact loses its open streams at once, not only its next command
  dispatcher.onOk((cmd) => {
    if (/^(device|share|contact)\./.test(cmd)) {
      stream.revalidate()
      // guest links through the relay: a new, revoked or no-longer-valid share changes the relay's allow list
      tunnel?.refreshAllowList()
    }
  })
  bus.subscribe((ev) => {
    if (ev.body.type === 'device.updated' && ev.body.device.revokedAt) stream.revalidate()
  })

  agents.start()
  agents.cancelOrphanedPermissions()
  if (o.daemon.connected()) await agents.reconcile().catch((e) => log.error('reconcile failed', { error: e }))
  // messages for later: the ones due while principiad was down go out once, now
  await laters.start().catch((e) => log.error('messages for later failed to start', { error: e }))
  // session search: the server's own session files are read in the background (never awaited here)
  sessions.start()

  let lastHourly = 0
  let ticking = false
  let polling: Promise<void> | null = null
  // the relay mailbox poll: a tick waits for it a few seconds at most, so a hung relay never holds up schedules,
  // limits or expiries (the poll goes on by itself; the next tick does not start a second one)
  const poll = async (): Promise<void> => {
    if (!services.people?.poll) return
    if (!polling) {
      polling = services.people
        .poll()
        .catch((e) => log.warn('people poll failed', { error: e }))
        .finally(() => {
          polling = null
        })
    }
    let timer: NodeJS.Timeout | undefined
    await Promise.race([polling, new Promise<void>((res) => (timer = setTimeout(res, POLL_WAIT_MS)))])
    clearTimeout(timer)
  }
  const tick = async (now: number = clock.now()): Promise<void> => {
    if (ticking) return
    ticking = true
    try {
      queue.tick(now)
      approvals.expire(now)
      stream.revalidate()
      // an expired guest link leaves the relay's allow list
      tunnel?.refreshAllowList()
      await routines.tick(now)
      await laters.tick(now)
      await agents.tickLimits(now)
      await poll()
      if (now - lastHourly >= 3_600_000) {
        lastHourly = now
        bus.prune()
        agents.pruneLogs(now)
        await worktrees.cleanup(now)
        await backups.tick(now)
      }
    } catch (e) {
      log.error('tick failed', { error: e })
    } finally {
      ticking = false
    }
  }

  const servers: Server[] = []
  let timer: NodeJS.Timeout | null = null

  const serve = (transport: Transport, listenOn: (s: Server) => Promise<void>): Promise<Server> => {
    const s = createServer(getRequestListener(buildApp(httpDeps, transport).fetch))
    // permission hooks and agent.wait hold a request up to 600 s (Node's default cuts at 300 s)
    s.requestTimeout = LONG_POLL_MS
    s.headersTimeout = 60_000
    s.on('upgrade', (req, socket, head) => stream.upgrade(transport, req, socket, head))
    servers.push(s)
    return listenOn(s).then(
      () => s,
      (e: unknown) => {
        servers.splice(servers.indexOf(s), 1)
        throw e
      },
    )
  }

  // The tailnet address may not exist yet at boot (tailscaled still coming up, or not logged in): listening there
  // fails with EADDRNOTAVAIL. That must not stop principiad (systemd would restart it in a loop and give up), so it
  // keeps serving on loopback and the socket and binds the tailnet address once it appears.
  let tailnetRetry: NodeJS.Timeout | null = null
  let closing = false
  const listenTailnet = (host: string, first: boolean): Promise<void> =>
    serve('tcp', (s) => new Promise((res, rej) => s.once('error', rej).listen(config.port, host, () => res()))).then(
      () => {
        if (!first) log.info('listening on the tailnet address', { host, port: config.port })
      },
      (e: unknown) => {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRNOTAVAIL' || closing) throw e
        if (first) log.warn('the tailnet address is not up yet; retrying every 5 s', { host })
        tailnetRetry = setTimeout(() => {
          tailnetRetry = null
          if (!closing) void listenTailnet(host, false).catch((err: unknown) => log.error('tailnet listen failed', { host, error: err }))
        }, TAILNET_RETRY_MS)
        tailnetRetry.unref()
      },
    )

  return {
    core,
    services,
    dispatcher,
    stream,
    app: (t) => buildApp(httpDeps, t),
    ownerToken: () => ownerToken,
    resolveBearer,
    tick,
    tunnel,
    async listen() {
      const tcp = await serve('tcp', (s) => new Promise((res, rej) => s.once('error', rej).listen(config.port, config.host, () => res())))
      if (config.tailnetHost) await listenTailnet(config.tailnetHost, true)
      // the socket's dir must be ours alone (0700): refuse to start otherwise; then the socket 0600 and the owner token
      ensurePrivateDir(config.runDir)
      ensurePrivateDir(dirname(config.socketPath))
      if (existsSync(config.socketPath)) unlinkSync(config.socketPath)
      ownerToken = writeOwnerToken(config.socketPath)
      await serve('unix', (s) => new Promise((res, rej) => s.once('error', rej).listen(config.socketPath, () => res())))
      chmodSync(config.socketPath, 0o600)
      timer = setInterval(() => void tick(), TICK_MS)
      void tick()
      tunnel?.start()
      const addr = tcp.address()
      const port = typeof addr === 'object' && addr ? addr.port : config.port
      log.info('principiad listening', { port, socket: config.socketPath })
      return { port }
    },
    async close() {
      closing = true
      if (tailnetRetry) clearTimeout(tailnetRetry)
      if (timer) clearInterval(timer)
      if (ownerToken) removeOwnerToken(config.socketPath, ownerToken)
      tunnel?.close()
      logins.close()
      connectors.close()
      stream.close()
      laters.stop()
      sessions.stop()
      agents.stop()
      // long-polls (permission hooks, agent.wait) hold requests up to 600 s: close() alone would wait for them
      const closed = Promise.all(servers.map((s) => new Promise<void>((res) => s.close(() => res()))))
      for (const s of servers) s.closeAllConnections()
      await closed
      o.daemon.close()
      db.close()
    },
  }
}

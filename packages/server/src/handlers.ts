/** The command handlers: one per command in COMMANDS (a missing one is a type error). */
import { AGENT_STATES, type AgentState, type ArgsOf, type Handlers, PrincipiaError, PROTOCOL_VERSION, type ServerStatus } from '@principia/protocol'
import type { Agents } from './agents.ts'
import type { Approvals } from './approvals.ts'
import type { Caller } from './auth.ts'
import type { Backups } from './backups.ts'
import type { Core } from './core.ts'
import { fireTimes } from './cron.ts'
import type { DaemonClient } from './daemon/types.ts'
import type { Devices } from './devices.ts'
import { guestAgentView } from './guest.ts'
import type { Ctx, HandlerTable } from './dispatch.ts'
import type { Inbox } from './inbox.ts'
import type { Laters } from './laters.ts'
import type { Library } from './library.ts'
import type { GitHubRepos } from './github.ts'
import type { Connectors } from './connectors.ts'
import type { Logins } from './logins.ts'
import { machineInfo } from './machine.ts'
import { type ImportMovePorts, type ImporterApi, PEOPLE_COMMANDS, type PeopleApi } from './plugins.ts'
import type { Projects } from './projects.ts'
import type { Queue } from './queue.ts'
import type { Routines } from './routines.ts'
import type { Sessions } from './sessions/index.ts'
import type { Runtimes } from './runtimes.ts'
import type { Terminals } from './terminals.ts'
import { decodeCursor, encodeCursor, iso } from './util.ts'
import type { ClientLog } from './client-log.ts'
import type { Images } from './images.ts'
import type { RelayClient } from './relay-client.ts'
import type { Voice } from './voice.ts'
import type { Worktrees } from './worktrees.ts'


export interface Services {
  core: Core
  daemon: DaemonClient
  projects: Projects
  worktrees: Worktrees
  agents: Agents
  approvals: Approvals
  inbox: Inbox
  queue: Queue
  routines: Routines
  laters: Laters
  library: Library
  sessions: Sessions
  devices: Devices
  backups: Backups
  runtimes: Runtimes
  terminals: Terminals
  logins: Logins
  connectors: Connectors
  github: GitHubRepos
  voice: Voice
  images: Images
  clientLog: ClientLog
  /** null: no relay is set */
  relay: RelayClient | null
  importer: ImporterApi | null
  people: PeopleApi | null
  startedAt: number
  version: string
  defaultHiveDbPath: string | null
}

const ownProject = (c: Caller): string | undefined => (c.kind === 'agent' ? c.agent.projectId : undefined)

export function buildHandlers(s: Services): HandlerTable {
  const { core } = s
  const unavailable = (what: string) => () => Promise.reject(new PrincipiaError('unavailable', `${what} is not installed on this server`))
  const people = <N extends (typeof PEOPLE_COMMANDS)[number]>(name: N): Handlers<Ctx>[N] => {
    const fn = s.people
      ? (args: unknown, ctx: Ctx) => (s.people!.handlers[name] as (a: unknown, c: Caller) => Promise<unknown>)(args, ctx.caller)
      : unavailable('People (invites, contacts, peers, shares, push)')
    return fn as unknown as Handlers<Ctx>[N]
  }
  const hivePath = (p: string | undefined): string => {
    const path = p ?? s.defaultHiveDbPath
    if (!path) throw new PrincipiaError('invalid_args', 'give hiveDbPath (no default v1 database is configured)')
    return path
  }

  const h: Handlers<Ctx> = {
    async status() {
      const counts = Object.fromEntries(AGENT_STATES.map((st) => [st, 0])) as ServerStatus['agents']
      for (const r of core.db.all<{ state: AgentState; n: number }>('SELECT state, COUNT(*) AS n FROM agents GROUP BY state')) counts[r.state] = Number(r.n)
      const hello = s.daemon.hello()
      return {
        protocol: PROTOCOL_VERSION,
        version: s.version,
        serverId: s.devices.identity().serverId,
        startedAt: iso(s.startedAt),
        daemon: { ok: s.daemon.connected(), pid: hello?.pid ?? null, version: hello?.daemon ?? null },
        queue: s.queue.status(),
        agents: counts,
        runtimes: await s.runtimes.list(),
        lastBackupAt: s.backups.lastBackupAt(),
        inboxUnresolved: s.inbox.unresolvedCount(),
      }
    },

    async 'server.size'() {
      return { vm: (await s.relay?.vm()) ?? null }
    },
    async 'server.resize'(a, ctx) {
      // it costs money: a person on a paired device asks for it, never something running on the VM itself
      if (ctx.caller.kind !== 'owner' || !ctx.caller.deviceId) throw new PrincipiaError('forbidden', 'change the size from the app on a paired device')
      if (!s.relay) throw new PrincipiaError('unavailable', 'this server has no relay')
      core.log.info('the VM changes size', { type: a.type, deviceId: ctx.caller.deviceId })
      return s.relay.resizeVm(a.type)
    },
    async 'server.machine'() {
      return machineInfo(core.config.dataDir)
    },
    async 'client.report'(a, ctx) {
      s.clientLog.add(ctx.caller.kind === 'owner' ? (ctx.caller.deviceId ?? null) : null, a)
      return { ok: true }
    },
    async 'client.log'(a) {
      return { items: s.clientLog.list(a) }
    },
    async 'image.upload'(a, ctx) {
      return { path: await s.images.part(ctx.caller.kind === 'owner' ? (ctx.caller.deviceId ?? 'server') : 'server', a) }
    },
    async 'image.get'(a) {
      return s.images.get(a.id, a.part)
    },
    async 'voice.transcribe'(a, ctx) {
      const words = [...s.projects.list(false).map((p) => p.name), ...core.config.voiceWords]
      return { text: await s.voice.part(ctx.caller.kind === 'owner' ? (ctx.caller.deviceId ?? 'server') : 'server', a, words) }
    },

    // ---- projects
    async 'project.list'(a, ctx) {
      return { items: s.projects.list(a.includeArchived, ownProject(ctx.caller) ?? null) }
    },
    async 'project.get'(a) {
      return s.projects.get(a.projectId)
    },
    async 'project.add'(a) {
      return s.projects.add(a)
    },
    async 'project.update'(a) {
      return s.projects.update(a)
    },
    async 'project.archive'(a) {
      return s.projects.archive(a.projectId)
    },
    async 'project.env.set'(a) {
      return { envKeys: s.projects.envSet(a.projectId, a.key, a.value) }
    },
    async 'project.env.unset'(a) {
      return { envKeys: s.projects.envUnset(a.projectId, a.key) }
    },

    // ---- worktrees
    async 'worktree.list'(a, ctx) {
      return { items: s.worktrees.list(a.projectId ?? ownProject(ctx.caller), a.includeRemoved) }
    },
    async 'worktree.create'(a) {
      return s.worktrees.create(a)
    },
    async 'worktree.remove'(a) {
      return s.worktrees.remove(a.worktreeId, a.force)
    },

    // ---- agents
    async 'agent.launch'(a, ctx) {
      const c = ctx.caller
      return s.agents.launch({
        projectId: a.projectId,
        prompt: a.prompt,
        name: a.name,
        cli: a.cli,
        model: a.model,
        permissionMode: a.permissionMode,
        worktree: a.worktree,
        limits: a.limits,
        parentId: c.kind === 'agent' ? c.agent.id : null,
        origin: c.kind === 'agent' ? { kind: 'agent', agentId: c.agent.id } : { kind: 'owner', deviceId: c.kind === 'owner' ? c.deviceId : null },
        trigger: c.kind === 'agent' ? 'agent' : 'manual',
      })
    },
    async 'agent.list'(a, ctx) {
      return s.agents.list({ ...a, projectId: a.projectId ?? ownProject(ctx.caller) })
    },
    async 'agent.get'(a, ctx) {
      const agent = s.agents.get(a.agentId)
      return ctx.caller.kind === 'guest' ? guestAgentView(agent) : agent
    },
    async 'agent.send'(a, ctx) {
      const c = ctx.caller
      const from = c.kind === 'agent' ? `agent ${c.agent.name} (${c.agent.id})` : c.kind === 'guest' ? 'a guest (shared chat)' : null
      const r = await s.agents.send(a.agentId, a.text, from)
      return c.kind === 'guest' ? { ...r, agent: guestAgentView(r.agent) } : r
    },
    async 'account.list'() {
      return { items: await s.logins.list() }
    },
    async 'connector.list'() {
      return { items: s.connectors.list(), callbackUrl: s.connectors.callbackUrl() }
    },
    async 'connector.connect'(a) {
      return s.connectors.connect(a)
    },
    async 'connector.remove'(a) {
      return { items: s.connectors.remove(a.slug) }
    },
    async 'github.repos'(a) {
      return s.github.list(a.query, a.limit, s.projects.list(false))
    },
    async 'account.login.start'(a) {
      return s.logins.start(a.tool)
    },
    async 'account.login.get'(a) {
      return s.logins.get(a.loginId)
    },
    async 'account.login.input'(a) {
      return s.logins.input(a.loginId, a.text)
    },
    async 'account.login.cancel'(a) {
      return s.logins.cancel(a.loginId)
    },
    async 'agent.update'(a) {
      const agent = s.agents.update(a.agentId, { name: a.name, avatar: a.avatar })
      // a routine run's picture is the routine's: its next runs show it too
      if (a.avatar !== undefined && agent.origin.kind === 'routine') s.routines.setAvatar(agent.origin.routineId, a.avatar)
      return agent
    },
    async 'agent.pin'(a) {
      return s.agents.pin(a.agentId, a.pinned)
    },
    async 'agent.later'(a) {
      return s.laters.create(a.agentId, a.at, a.text)
    },
    async 'agent.later.list'(a) {
      return { items: s.laters.list(a) }
    },
    async 'agent.later.cancel'(a) {
      return s.laters.cancel(a.laterId)
    },
    async 'library.list'(a) {
      return s.library.list(a)
    },

    // ---- sessions
    async 'session.search'(a) {
      return s.sessions.search(a)
    },
    async 'session.get'(a) {
      return s.sessions.get(a.key, a.limit)
    },
    async 'session.continue'(a, ctx) {
      return s.sessions.continue(a, ctx.caller)
    },
    async 'session.machines'() {
      return s.sessions.machines()
    },
    async 'session.import'(a, ctx) {
      return s.sessions.import(a, ctx.caller)
    },
    async 'session.import.state'(a, ctx) {
      return s.sessions.importState(a, ctx.caller)
    },
    async 'agent.read'(a, ctx) {
      const r = s.agents.read(a.agentId, a.after, a.limit)
      // a guest sees the conversation with project secrets masked, as it sees the terminal
      if (ctx.caller.kind !== 'guest') return r
      return { ...r, items: r.items.map((i) => ({ ...i, text: s.core.redactor.mask(i.text) })) }
    },
    async 'agent.subagents'(a) {
      return s.agents.listSubagents(a.agentId, a.limit)
    },
    async 'agent.wait'(a) {
      return s.agents.wait(a.agentId, a.until, a.timeoutS)
    },
    async 'agent.clear'(a) {
      return s.agents.clear(a.agentId, a.cleared)
    },
    async 'agent.stop'(a) {
      return s.agents.stopAgent(a.agentId, { state: 'done', reason: 'stopped', detail: a.reason ?? null })
    },
    async 'agent.resume'(a) {
      return s.agents.resume(a.agentId, a.note)
    },
    async 'agent.report'(a, ctx) {
      const id = a.agentId ?? (ctx.caller.kind === 'agent' ? ctx.caller.agent.id : null)
      if (!id) throw new PrincipiaError('invalid_args', 'give agentId (only an agent may omit it)')
      return s.agents.report(id, a.status, a.summary)
    },
    async 'terminal.take'(a, ctx) {
      s.agents.get(a.agentId)
      const c = ctx.caller
      if (c.kind !== 'owner') throw new PrincipiaError('forbidden', 'only the owner writes into a terminal')
      return { agentId: a.agentId, writer: s.terminals.takeFor(a.agentId, c.deviceId, a.connId) }
    },
    async 'terminal.get'(a, ctx) {
      s.agents.get(a.agentId)
      const procId = s.agents.procOf(a.agentId)
      let size: { cols: number; rows: number } | null = null
      if (procId && s.daemon.connected()) {
        const p = (await s.daemon.request('list', {})).procs.find((x) => x.procId === procId)
        if (p) size = { cols: p.cols, rows: p.rows }
      }
      // a guest never learns which of the owner's devices writes
      return { agentId: a.agentId, writer: ctx.caller.kind === 'guest' ? null : s.terminals.writerOf(a.agentId), size }
    },

    // ---- runs and queue
    async 'run.list'(a, ctx) {
      return s.routines.listRuns({ ...a, projectId: ownProject(ctx.caller) })
    },
    async 'queue.status'() {
      return s.queue.status()
    },
    async 'queue.pause'() {
      return s.queue.pause('manual', null)
    },
    async 'queue.resume'() {
      const st = s.queue.resume()
      await s.routines.dispatch(core.clock.now())
      return st.paused ? st : s.queue.status()
    },

    // ---- approvals and inbox
    async 'approval.list'(a) {
      return s.approvals.list(a)
    },
    async 'approval.get'(a) {
      return s.approvals.get(a.approvalId)
    },
    async 'approval.decide'(a, ctx) {
      return s.approvals.decide(a.approvalId, a.decision, { note: a.note, presence: a.presence, deviceId: ctx.caller.kind === 'owner' ? ctx.caller.deviceId : null })
    },
    async 'inbox.list'(a) {
      return s.inbox.list(a)
    },
    async 'inbox.read'(a) {
      return { updated: s.inbox.markRead(a.itemIds) }
    },
    async 'inbox.resolve'(a) {
      return s.inbox.resolve(a.itemId)
    },

    // ---- routines
    async 'routine.list'(a, ctx) {
      return { items: s.routines.list({ ...a, projectId: a.projectId ?? ownProject(ctx.caller) }) }
    },
    async 'routine.get'(a) {
      return s.routines.get(a.routineId)
    },
    async 'routine.create'(a) {
      return s.routines.create(a)
    },
    async 'routine.update'(a) {
      const { routineId, ...rest } = a
      return s.routines.update(routineId, rest)
    },
    async 'routine.enable'(a) {
      return s.routines.setEnabled(a.routineId, true)
    },
    async 'routine.disable'(a) {
      return s.routines.setEnabled(a.routineId, false)
    },
    async 'routine.delete'(a) {
      s.routines.delete(a.routineId)
      return { ok: true as const }
    },
    async 'routine.run'(a) {
      return s.routines.runNow(a.routineId)
    },
    async 'routine.preview'(a) {
      const from = a.from ? Date.parse(a.from) : core.clock.now()
      return { times: fireTimes(a.cron, a.tz, from, a.count).map(iso) }
    },

    // ---- devices
    async 'device.pair.start'(a) {
      return s.devices.pairStart(a.name)
    },
    async 'device.pair.complete'(a) {
      return s.devices.pairComplete(a)
    },
    async 'device.list'(a) {
      return { items: s.devices.list(a.includeRevoked) }
    },
    async 'device.revoke'(a) {
      return s.devices.revoke(a.deviceId)
    },

    // ---- people (injected)
    'push.register': people('push.register'),
    'invite.create': people('invite.create'),
    'invite.accept': people('invite.accept'),
    'contact.list': people('contact.list'),
    'contact.get': people('contact.get'),
    'contact.update': people('contact.update'),
    'contact.revoke': people('contact.revoke'),
    'peer.send': people('peer.send'),
    'peer.list': people('peer.list'),
    'share.create': people('share.create'),
    'share.list': people('share.list'),
    'share.revoke': people('share.revoke'),
    async 'share.self'(_a, ctx) {
      const c = ctx.caller
      if (c.kind !== 'guest') throw new PrincipiaError('bad_request', 'share.self is for a guest link (call it with the share token)')
      return { shareId: c.share.id, mode: c.share.mode, expiresAt: c.share.expiresAt, agent: guestAgentView(s.agents.get(c.share.agentId)) }
    },

    // ---- ops
    async 'audit.list'(a) {
      const rows = core.db.all<Record<string, unknown>>(
        `SELECT * FROM audit WHERE (:cmd IS NULL OR cmd = :cmd) AND (:kind IS NULL OR actor_kind = :kind) AND (:after IS NULL OR id < :after)
         ORDER BY id DESC LIMIT :limit`,
        { cmd: a.cmd ?? null, kind: a.actorKind ?? null, after: decodeCursor(a.cursor), limit: a.limit + 1 },
      )
      const items = rows.slice(0, a.limit).map((r) => ({
        id: String(r.id),
        at: String(r.at),
        actor: JSON.parse(String(r.actor)),
        cmd: String(r.cmd),
        args: r.args === null ? null : JSON.parse(String(r.args)),
        outcome: String(r.outcome) as 'ok',
        errorCode: r.error_code === null ? null : String(r.error_code),
        idempotencyKey: r.idempotency_key === null ? null : String(r.idempotency_key),
        approvalId: r.approval_id === null ? null : String(r.approval_id),
      }))
      return { items, next: rows.length > a.limit ? encodeCursor(items.at(-1)!.id) : null }
    },
    async 'backup.run'() {
      return s.backups.run('manual')
    },
    async 'backup.list'(a) {
      return { items: s.backups.list(a.limit) }
    },
    async 'backup.drill'(a) {
      return s.backups.drill(a.backupId)
    },
    async 'runtime.list'() {
      return { items: await s.runtimes.list() }
    },
    async 'runtime.pin'(a) {
      return s.runtimes.pin(a.cli, a.version)
    },
    async 'runtime.rollback'(a) {
      return s.runtimes.rollback(a.cli)
    },

    // ---- v1 migration (via @principia/importer)
    async 'import.plan'(a) {
      if (!s.importer) throw new PrincipiaError('unavailable', 'the v1 importer is not installed on this server')
      return s.importer.plan(hivePath(a.hiveDbPath))
    },
    async 'import.routine'(a) {
      if (!s.importer) throw new PrincipiaError('unavailable', 'the v1 importer is not installed on this server')
      return importRoutine(s, a.v1ScheduleId, a.projectId, hivePath(a.hiveDbPath), a.overrides)
    },
  }
  return h as unknown as HandlerTable
}

/**
 * Moves one v1 schedule through the importer: the routine is created and enabled here and the schedule is disabled in
 * v1 in the same operation; if v1 cannot be disabled the routine is disabled again, so it never fires in two places.
 * Repeating it for a schedule already moved returns the existing routine.
 */
async function importRoutine(s: Services, v1ScheduleId: string, projectId: string, hiveDbPath: string, overrides: ArgsOf<'import.routine'>['overrides']) {
  const { core } = s
  const ports: ImportMovePorts = {
    async findImported(v1) {
      const r = core.db.get<{ id: string }>(`SELECT id FROM routines WHERE deleted_at IS NULL AND json_extract(imported_from, '$.v1ScheduleId') = :v1`, { v1 })
      return r ? s.routines.get(r.id) : null
    },
    async createRoutine(input) {
      return s.routines.create(input)
    },
    async setRoutineEnabled(id, enabled) {
      return s.routines.setEnabled(id, enabled)
    },
  }
  try {
    return await s.importer!.move({ hiveDbPath, v1ScheduleId, projectId, ...(overrides ? { overrides: stripUndef(overrides) } : {}) }, ports)
  } catch (e) {
    if (e instanceof PrincipiaError) throw e
    const code = (e as { code?: string }).code
    const msg = (e as Error).message
    if (code === 'not_found') throw new PrincipiaError('not_found', msg)
    if (code === 'needs_human' || code === 'disabled_in_v1') throw new PrincipiaError('conflict', msg, { hint: 'review it with import.plan' })
    if (code === 'too_close_to_fire') throw new PrincipiaError('conflict', msg)
    if (code === 'v1_disable_failed') throw new PrincipiaError('unavailable', msg)
    throw e
  }
}


/** drops undefined fields (exactOptionalPropertyTypes) */
function stripUndef<T extends Record<string, unknown>>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> }
}

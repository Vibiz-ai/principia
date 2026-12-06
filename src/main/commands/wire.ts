/**
 * CLI-FIRST.md §1.1 wire: builds the command layer over the registered handlers and points every client at it: the
 * window's IPC (founder/ui), the phone (founder/phone), the local socket (session tokens). Tokens are minted into every
 * spawn's env through the reaper's tag and die with their owner. Failure here leaves Principia working as before.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { z } from 'zod'
import { app } from 'electron'
import type { InvokeChannel } from '../../shared/ipc'
import type { Ask } from '../../shared/live'
import { newId } from '../../shared/ids'
import { HiveError } from '../../shared/errors'
import type { Hive } from '../hive'
import { invokeLocal, parseRequest, setUiDispatch } from '../ipc'
import { REQUEST_SCHEMAS } from '../ipcSchemas'
import { log } from '../log'
import { PHONE_CHANNELS } from '../remote/api'
import type { Reaper } from '../engine/reaper'
import { businessIdByName } from './businessName'
import { devOpener } from './devOpener'
import { Approvals, cardDetail, type ApprovalView, type AskSink } from './approvals'
import { askRootFor } from './askRoot'
import { homedir } from 'node:os'
import { makeAgentRoutes } from './agentRoutes'
import { inAuthorCompany } from '../author/wire'
import { Audit } from './audit'
import { makeComposites } from './composites'
import { CommandLayer } from './dispatch'
import { setCommandLayer } from './hooks'
import { Limits } from './limits'
import { loadPeerCred, makePeerCheck, type PeerStatus } from './peer'
import { Requests } from './requests'
import { dbScopeHost } from './scope'
import { socketPathFor, startCommandSocket, type CommandSocket } from './socket'
import { Tokens } from './tokens'
import { isPublicStatus, publicStatus } from './publicStatus'
import { companyPath, topFields, type FieldKind } from './schemaShape'
import { TOOL_SCHEMA_PREFIX } from './flags'
import { setPrincipiaCli } from './mcpAttach'
import { COMPANY_TOOL_DEFS, TASK_TOOL_DEFS } from '../company/taskToolDefs'
import { AUTHOR_TOOL_DEFS, SLACK_TOOL_DEFS, SLACK_WORK_TOOL_DEFS } from '../author/server/tools'
import { z as zod } from 'zod'
import { onEmit } from '../ipc'
import { CLI_BIN_ENV, writeCliLauncher } from './cliBin'
import type { CliHost } from './composite/cli'
import { clone as gitClone, defaultGhExec, ghEnv } from '../onboarding/github'
import { defaultCloneDir } from '../handlers/onboarding'
import { PERSONAL_COMPANY_ID } from '../../shared/company'
import { FOUNDER_CLI } from '../../shared/commands/types'
import { execFile } from 'node:child_process'
import { BrowserWindow, dialog, shell } from 'electron'
import { People } from './people'
import { isPairingCommand, pairOverSocket, Pairing, recordPairing, type PairView } from './pairing'
import { VibizLinks, VibizReader, VIBIZ_KEY, type VibizExec } from '../business/vibiz'
import type { BusinessHost } from './composite/business'
import { baseChildEnv } from '../loginEnv'
import { ApprovalPush, PhonePushTokens } from '../push/approvalPush'
import type { PushSendResponse, ShareCreated, ShareView } from '../../shared/cloud'
import type { ExtrasHost } from './composite/extras'
import { artifactSink } from '../browser/wire'
import { guardedArtifact } from '../handlers/artifacts'
import { Simctl } from '../sim/simctl'
import { resolveOwnerCaller } from './callers'
import { SeatRefusal } from './composite/seat'
import { ForumRefusal, type ForumCaller } from '../forum/agentApi'
import type { ForumTool } from '../forum/protocol'
import { FORUM_TOOL_COMMANDS, browserToolCommand } from '../../shared/commands/seatTools'
import type { BrowserToolResult } from '../../shared/browser'
import type { DB } from '../db'

export interface CommandWiring {
  layer: CommandLayer
  tokens: Tokens
  pairing: Pairing
  socketPath: string
  peerStatus: PeerStatus
  close(): Promise<void>
}

/** The approval card: an Ask (kind 'command') on the caller's live agent, in Needs you on the Mac and the phone. */
function askSink(h: Hive): AskSink {
  return {
    open(a: ApprovalView) {
      if (!h.live) return null
      const c = a.caller
      const sessionId = 'sessionId' in c ? (c.sessionId ?? null) : null
      const stepId = 'stepId' in c ? (c.stepId ?? null) : null
      // a shell session has no live agent: the card gets one to hang on (askRoot.ts), so it reaches the Mac and phone
      const live = h.live
      const root = askRootFor(
        {
          rootOfSession: (id) => live.rootOfSession(id),
          rootOfStep: (id) => live.rootOfStep(id),
          getSession: (id) => h.store.getSession(id),
          getAgent: (id) => live.getAgent(id),
          insertAgent: (n) => {
            const made = live.insertAgent(n)
            h.onLiveEvent({ type: 'agent.updated', agent: made })
            return made
          }
        },
        sessionId,
        stepId,
        // the founder's paired terminal has no session: its cards hang on one "Terminal" root (askRoot.ts)
        c.kind === 'founder' ? { key: `founder/${c.via}`, title: c.via === 'cli' ? 'Terminal' : `Founder (${c.via})`, cwd: homedir() } : undefined
      )
      if (!root) return null
      const ask: Ask = {
        id: newId('ask'),
        agentId: root.id,
        rootId: root.rootId,
        sessionId: sessionId ?? root.sessionId,
        runId: ('runId' in c ? (c.runId ?? null) : null) ?? root.runId,
        stepId: stepId ?? root.stepId,
        provider: root.provider,
        kind: 'command',
        channel: 'cli',
        title: a.summary.slice(0, 200),
        detail: cardDetail(a),
        toolName: null,
        toolInput: null,
        question: `principia ${a.command}`,
        options: [
          { id: 'approve', label: 'Approve', kind: 'allow' },
          { id: 'deny', label: 'Deny', kind: 'deny' }
        ],
        status: 'open',
        answer: null,
        answeredVia: null,
        createdAt: a.createdAt,
        answeredAt: null,
        expiresAt: a.expiresAt,
        cmdApprovalId: a.id
      }
      const stored = h.live.insertAsk({ ...ask, companyId: a.companyId ?? undefined } as Ask & { companyId?: string })
      h.onLiveEvent({ type: 'ask.updated', ask: stored })
      h.statusChanged()
      return stored.id
    },
    close(askId, outcome) {
      if (!h.live) return
      const cur = h.live.getAsk(askId)
      if (!cur || cur.status !== 'open') return
      const u = h.live.updateAsk(askId, {
        status: outcome === 'expired' ? 'expired' : outcome === 'denied' || outcome === 'failed' ? 'answered' : 'answered',
        answer: outcome === 'expired' ? null : { askId, optionId: outcome === 'approved' ? 'approve' : 'deny' },
        answeredVia: outcome === 'expired' ? 'timeout' : 'hive',
        answeredAt: new Date().toISOString()
      })
      h.onLiveEvent({ type: 'ask.updated', ask: u })
      h.statusChanged()
    }
  }
}

/** The input schema of a `hive` server tool (task_*, company_*, slack_*, hive_workflow_*), from its definition. */
function hiveToolInputSchema(tool: string): Record<string, unknown> | null {
  const defs: Record<string, { inputSchema: Record<string, unknown> }> = { ...TASK_TOOL_DEFS, ...COMPANY_TOOL_DEFS, ...AUTHOR_TOOL_DEFS, ...SLACK_TOOL_DEFS, ...SLACK_WORK_TOOL_DEFS }
  const d = defs[tool]
  return d ? (JSON.parse(JSON.stringify(d.inputSchema)) as Record<string, unknown>) : null
}

/** A channel's request as JSON Schema (agent-context, MCP), cached; null when zod cannot say. */
const schemaCache = new Map<string, Record<string, unknown> | null>()
function requestSchema(channel: string): Record<string, unknown> | null {
  if (!schemaCache.has(channel)) {
    let v: Record<string, unknown> | null = null
    try {
      if (channel.startsWith(TOOL_SCHEMA_PREFIX)) {
        // a hive server tool as a command: its own input schema (the same the `hive` server lists)
        v = hiveToolInputSchema(channel.slice(TOOL_SCHEMA_PREFIX.length))
      } else {
        const sch = (REQUEST_SCHEMAS as Record<string, z.ZodType>)[channel]
        if (sch) v = zod.toJSONSchema(sch, { unrepresentable: 'any', io: 'input' }) as Record<string, unknown>
        if (v) delete v.$schema
      }
    } catch {
      v = null
    }
    schemaCache.set(channel, v)
  }
  return schemaCache.get(channel) ?? null
}

/** What the CLI phase's composites need, from the running app (CLI-FIRST.md §9-§11). */
function cliHost(h: Hive): Omit<CliHost, 'appVersion'> {
  return {
    hiveTool: (owner, tool, args, hints, signal) => {
      if (!h.author) throw new HiveError('not_implemented', 'The task, Slack and routine tools are not available in this Principia')
      return h.author.serve(owner, tool, args, hints, signal)
    },
    hq: {
      overview: () => {
        if (!h.hq) throw new HiveError('not_implemented', 'General is not available yet')
        return h.hq.overview()
      },
      call: (tool, args, signal) => {
        if (!h.hq) throw new HiveError('not_implemented', 'General is not available yet')
        return h.hq.call(tool, args, signal)
      }
    },
    session: (id) => h.store.getSession(id),
    chat: (id) => {
      const s = h.store.getSession(id)
      if (!s || !h.chats) return null
      const v = h.chats.snapshot(id, s)
      return v.mode === 'chat' || v.available ? { turn: v.turn, items: v.items } : null
    },
    rootAgentOf: (id) => {
      const a = h.live?.rootOfSession(id)
      return a ? { id: a.id, status: a.status } : null
    },
    terminalText: (id, max) => {
      if (!h.store.getSession(id)) return null
      try {
        const att = h.sessions.attach(id)
        const t = att.scrollback
        return h.vault.redact(t.length > max ? t.slice(-max) : t)
      } catch {
        return h.sessions.readLogTail(id, max)
      }
    },
    terminalWrite: (id, data) => h.sessions.writeKeys(id, data),
    // prompts typing could answer: a command approval card (kind 'command') is decided with approval approve / deny,
    // the CLI that asked already exited, so it never blocks `terminal send`
    openAsksOf: (id) => (h.live?.listOpenAsks() ?? []).filter((a) => a.sessionId === id && a.kind !== 'command').length,
    clone: async (url, into) => {
      const gh = /^[\w.-]+\/[\w.-]+$/.test(url.trim())
      const job = gitClone(gh ? { fullName: url.trim() } : { url: url.trim() }, into ?? defaultCloneDir(), undefined, { redact: (t) => h.vault.redact(t), createParent: !into })
      const r = await job.promise
      return { path: r.path }
    },
    worktreeBaseSha: (id) => {
      try {
        return (h.db.prepare('SELECT base_sha AS b FROM worktrees WHERE id = ?').get(id) as { b: string | null } | undefined)?.b ?? null
      } catch {
        return null
      }
    },
    exec: async (file, args, cwd, timeoutMs) => {
      const r = await defaultGhExec(file, args, { env: ghEnv(), cwd, timeoutMs }).promise
      if (r.spawnError) throw new HiveError('not_implemented', `${file} is not installed`)
      return { code: r.code, stdout: r.stdout, stderr: h.vault.redact(r.stderr) }
    },
    onEvent: (fn) => onEmit((e, p) => fn(e, p))
  }
}

/** §12.1: runs one allowlisted vibiz read (vibiz.ts builds the argv; nothing from a request reaches it). */
const execVibiz: VibizExec = (argv, o) =>
  new Promise((resolve) => {
    execFile(argv[0]!, argv.slice(1), { env: o.env, cwd: o.cwd, timeout: o.timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === 'number' ? (e as unknown as { code: number }).code : 1) : 0
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (e && code !== 0 && !stderr ? e.message : '') })
    })
  })

/** §12: what `business show`, `business link|login` read and change. */
function businessHost(h: Hive, db: Hive['db']): BusinessHost {
  const links = new VibizLinks(db)
  const vibiz = new VibizReader({
    exec: execVibiz,
    keyOf: (companyId) => {
      try {
        return h.vault.resolve([VIBIZ_KEY], companyId)[VIBIZ_KEY] ?? null
      } catch {
        return null
      }
    },
    baseEnv: () => baseChildEnv()
  })
  return {
    passport: (id) => {
      const p = h.company.listPassports({ includeArchived: true }).find((x) => x.id === id)
      return p ? { id: p.id, name: p.name, mission: p.mission ?? '', audience: p.audience ?? '', products: p.products ?? '', goals: p.goals ?? '', pausedAt: p.pausedAt ?? null, archivedAt: p.archivedAt ?? null, autopilot: !!p.autopilot } : null
    },
    projects: async (id) => {
      const all = (await invokeLocal('repos:list', {} as never)) as { id: string; name: string; companyId?: string | null }[]
      return (Array.isArray(all) ? all : []).filter((r) => (r.companyId ?? PERSONAL_COMPANY_ID) === id).map((r) => ({ id: r.id, name: r.name }))
    },
    agents: async (id) => {
      const all = (await invokeLocal('companyAgents:list', { companyId: id } as never)) as { id: string; name: string; kind: string; pausedAt: string | null; archivedAt: string | null }[]
      return (Array.isArray(all) ? all : []).filter((a) => !a.archivedAt).map((a) => ({ id: a.id, name: a.name, kind: a.kind, paused: !!a.pausedAt }))
    },
    links,
    vibiz,
    logins: h.businessLogins
  }
}

/**
 * §12.4: the Mac card of a terminal asking to pair: the code it shows, Approve or Deny. Closes itself when the request
 * is decided elsewhere or expires (the signal).
 */
/**
 * The Mac's card for `principia login`. Always a sheet on a window: on macOS a message box with no window runs modal
 * and stalls the whole main process (every socket call, every agent) until it is answered. With no window open (a
 * headless Principia) the card gets a small window of its own, closed when the card is answered or ends.
 */
async function pairCard(r: PairView, signal: AbortSignal): Promise<'approve' | 'deny' | null> {
  const open = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible())
  const own = open
    ? null
    : new BrowserWindow({ width: 480, height: 120, title: 'Pair a terminal', resizable: false, minimizable: false, maximizable: false, fullscreenable: false, backgroundColor: '#0a0c0d', show: true, webPreferences: { sandbox: true, javascript: false } })
  const win = open ?? own!
  try {
    try {
      app.focus({ steal: true })
      win.focus()
    } catch {
      /* the sheet still shows */
    }
    const res = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Deny', 'Approve'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Pair a terminal',
      message: `Let a terminal act as you? Code ${r.code}`,
      detail: `A terminal that calls itself "${r.label}" (its own words: Principia cannot check them) asks to use Principia as you (the founder): every business, every command.\n\nApprove only if you just ran principia login in your own terminal and it shows the code ${r.code}. It stays paired while you use it (30 days from the last use); principia logout or app cli-devices revoke ends it.`,
      signal
    })
    if (signal.aborted) return null
    return res.response === 1 ? 'approve' : 'deny'
  } finally {
    if (own && !own.isDestroyed()) own.destroy()
  }
}

/** HIVE_DEV_FOUNDER_CLI (dev builds only): `<userData>/cli/founder.token`, 0600, one day, a fresh one each start. */
function writeDevFounderToken(userData: string, tokens: Tokens): void {
  try {
    const { token } = tokens.mintWithCaller(FOUNDER_CLI, { depth: 0, ttlMs: 86_400_000 })
    const dir = path.join(userData, 'cli')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(dir, 'founder.token'), `${token}\n`, { mode: 0o600 })
    log.warn('commands: dev founder token written (HIVE_DEV_FOUNDER_CLI); never in a packaged app')
  } catch (e) {
    log.warn('commands: dev founder token not written', { e: String(e) })
  }
}

export async function registerCommandLayer(h: Hive): Promise<CommandWiring> {
  const db = h.db
  const redact = (s: string): string => {
    try {
      return h.vault.redact(s)
    } catch {
      return s
    }
  }
  const tokens = new Tokens(db)
  const people = new People(db)
  const requests = new Requests(db)
  const audit = new Audit(db, redact)
  const approvals = new Approvals(db)
  const limits = new Limits(db)
  // a fresh start: nothing from before the quit is still running, except the sessions the session daemon kept running
  // (taken back already, or pending: their daemon lives but did not answer yet; CLI-FIRST.md §13.3.2); their tokens
  // keep working and still die when they end. A pending one that ends without being taken back loses its token then.
  const sd = h.sessionDaemon
  tokens.revokeAllOwned(new Set([...h.safe(() => h.sessions?.heldIds() ?? [], [] as string[]), ...h.safe(() => [...(sd?.pending ?? [])], [] as string[])]))
  h.safe(() => sd?.onPendingEnded?.((ids) => ids.forEach((id) => tokens.revokeOwner(id))), undefined)
  requests.failInterrupted()
  approvals.setSink(askSink(h))

  const reaper = h.reaper as Reaper | null
  // packaged: Contents/Resources/native; dev (out/main/index.js): the repo's native/peercred build
  const peerCred = loadPeerCred([
    path.join(process.resourcesPath ?? '', 'native', 'peercred.node'),
    path.join(__dirname, '..', '..', 'native', 'peercred', 'build', 'Release', 'peercred.node'),
    path.join(app.getAppPath(), 'native', 'peercred', 'build', 'Release', 'peercred.node')
  ])
  const peerStatus: PeerStatus = peerCred && reaper && typeof reaper.belongsTo === 'function' ? 'ok' : 'unavailable'
  if (peerStatus === 'unavailable') log.warn('commands: socket peer check unavailable (native/peercred not built); tokens still work')

  // §12.4: a terminal pairs as the founder only from outside every Principia session (the founder token's own rule)
  const pairing = new Pairing({
    tokens,
    refuse: async (pid) => {
      // no reaper, no way to tell an agent's process from the founder's terminal: closed
      if (!reaper) return 'Principia cannot check which session a process belongs to'
      if (await reaper.underAnyOwner(pid)) return 'it runs inside a Principia session'
      return typeof reaper.escapedOwner === 'function' ? await reaper.escapedOwner(pid) : null
    },
    confirm: (r, signal) => pairCard(r, signal),
    audit: (e) => recordPairing(audit, e),
    log
  })
  const business = businessHost(h, db)

  const takes = new Map<string, string[] | null>()
  const fields = new Map<string, Map<string, FieldKind> | null>()
  // §12.5: browser ops, open-url, artifact share, the iOS Simulator
  const sim = new Simctl()
  const extras: ExtrasHost = {
    browser: () => {
      const b = h.browser
      if (!b) return null
      return {
        run: (companyId, scope, agent, tool, args, opts) => b.service.run(companyId, scope, agent, tool, args, opts),
        clearCookies: (companyId, filter) => b.host.extras(companyId, 'founder').cookies.clear(filter)
      }
    },
    // QA: a dev build may log links instead of opening the founder's browser (devOpener.ts); packaged: always opens
    openExternal: devOpener(process.env, app.isPackaged) ?? ((url) => shell.openExternal(url)),
    cloud: () => {
      const link = h.cloud?.link
      const linked = !!link?.linked
      return {
        linked,
        createShare: (req) => link!.call((c) => c.call<ShareCreated>('shareCreate', { body: req, timeoutMs: 120_000 })),
        listShares: (companyId) => link!.call((c) => c.call<ShareView[]>('shares', companyId ? { query: { companyId } } : {})),
        deleteShare: async (id) => {
          await link!.call((c) => c.call('shareDelete', { params: { id } }))
        }
      }
    },
    artifact: (id) => guardedArtifact(h, id),
    artifacts: artifactSink(h),
    sim: () => sim,
    showSimulator: () =>
      new Promise<void>((resolve) => {
        execFile('open', ['-a', 'Simulator'], () => resolve())
      })
  }
  app.once('will-quit', () => sim.stopAll())
  const layer = new CommandLayer({
    db,
    invoke: (channel, req) => invokeLocal(channel, req as never),
    parse: (channel, raw) => parseRequest(channel, raw),
    takesCompany: (channel: InvokeChannel) => {
      if (!takes.has(channel)) takes.set(channel, companyPath(REQUEST_SCHEMAS[channel] as unknown as z.ZodType))
      return takes.get(channel) ?? null
    },
    fieldsOf: (channel: InvokeChannel) => {
      if (!fields.has(channel)) fields.set(channel, topFields(REQUEST_SCHEMAS[channel] as unknown as z.ZodType))
      return fields.get(channel) ?? null
    },
    scopeHost: dbScopeHost(db),
    tokens,
    approvals,
    requests,
    audit,
    limits,
    composites: makeComposites({
      approvals,
      audit,
      requests,
      limits,
      appVersion: app.getVersion(),
      cli: cliHost(h),
      requestSchema,
      runtime: () => h.runtime?.host ?? null,
      business: () => business,
      people: () => people,
      extras: () => extras,
      seat: () => {
        const f = h.forum
        if (!f) return null
        return {
          seatOfStep: (stepId) => f.seatOfStep(stepId),
          callTool: (seat, tool, args, signal) =>
            f.callTool(seat as ForumCaller, tool as ForumTool, args, signal).catch((e: unknown) => {
              throw e instanceof ForumRefusal ? new SeatRefusal(e.message) : e
            })
        }
      },
      cliDevices: () => ({
        tokens,
        pairing,
        // packaged: the app's own Contents/Resources/bin/principia; dev: the launcher written at startup
        cliTarget: () => (app.isPackaged ? path.join(process.resourcesPath, 'bin', 'principia') : path.join(h.paths.userData, 'run', 'bin', 'principia')),
        pathEnv: () => baseChildEnv().PATH ?? process.env.PATH ?? ''
      })
    }),
    people,
    agentRoutes: makeAgentRoutes({
      run: (owner, args, signal) => {
        if (!h.author) throw new HiveError('not_implemented', 'Workflow runs by agents are not available in this Principia')
        return h.author.run(owner, args, signal)
      },
      stepOwner: ({ runId, stepId, taskId }) => {
        const run = h.store.getRun(runId)
        if (!run) return null
        const root = h.live?.rootOfStep(stepId) ?? null
        return { kind: 'step', sessionId: null, runId, stepId, agentId: root?.id ?? null, ownerKey: taskId ? `task:${taskId}` : `step:${stepId}`, ownerLabel: run.title, adapter: root?.provider ?? 'claude' }
      },
      invoke: (channel, req) => invokeLocal(channel, req as never),
      inCompany: inAuthorCompany
    }),
    peerCheck: peerStatus === 'ok' && reaper ? makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p), ...(typeof reaper.escapedOwner === 'function' ? { escapedOwner: (p: number) => reaper.escapedOwner(p) } : {}) }, { log }) : null,
    companyIdOf: (q) => {
      let all: { id: string; name: string }[]
      try {
        all = h.company.listPassports({ includeArchived: false })
      } catch {
        return null
      }
      // several matches throw bad_request naming them (dispatch hides that from business callers)
      return businessIdByName(all, q)
    },
    companyName: (id) => {
      try {
        return h.company.listPassports({ includeArchived: true }).find((p) => p.id === id)?.name ?? null
      } catch {
        return null
      }
    },
    redact,
    phoneChannels: new Set<string>([...PHONE_CHANNELS, 'sessions:create']),
    peerStatus: () => peerStatus,
    log
  })
  setCommandLayer(layer)
  // CLI-FIRST.md §1 rule 4, §10: the principia-forum and principia-browser servers keep their own tokens, but every
  // call now runs through the command layer as the token's owner (one code path: audit, idempotency, rate, limits)
  routeServersThroughCommands(h, db, layer)
  setUiDispatch((channel, req, run) => layer.ui(channel, req, run))
  // §5 / §13.4: an approval card reaches the founder's phone by push (through the linked cloud; never wakes it)
  const push = new ApprovalPush({
    tokens: new PhonePushTokens(db),
    relay: () => {
      const link = h.cloud?.link
      if (!link?.linked) return null
      return { send: (p) => link.call((c) => c.call<PushSendResponse>('pushSend', { body: p }), { wake: false }) }
    },
    log
  })
  approvals.on('changed', (v: Parameters<ApprovalPush['onChanged']>[0]) => {
    void push.onChanged(v).catch((e: unknown) => log.warn('push: failed', { e: String(e) }))
  })
  approvals.start()

  const socketPath = socketPathFor(h.paths.userData)
  let sock: CommandSocket | null = null
  try {
    sock = await startCommandSocket({
      path: socketPath,
      peerCred,
      log,
      handle: (env, peerPid, stream) => {
        // §13.3: `principia status` with no token says only that Principia runs (serve, serve service status)
        if (!env.token && isPublicStatus(env.command)) return Promise.resolve(publicStatus({ appVersion: app.getVersion(), headless: h.runtime?.host.headless() ?? false, peerCheck: peerStatus }))
        // §12.4: `principia login` has no token yet: it asks to pair, then collects its founder token
        const pairStep = !env.token ? isPairingCommand(env.command) : null
        if (pairStep) return pairOverSocket(pairing, pairStep, env, peerStatus === 'ok' ? peerPid : undefined, stream)
        return layer.call(env, { kind: 'socket', token: env.token ?? null, peerPid: peerStatus === 'ok' ? peerPid : undefined, stream })
      }
    })
  } catch (e) {
    log.error('commands: socket unavailable', { path: socketPath, e: String(e) })
  }
  // Dev and QA only, until §12.4 pairing (business phase): a dev build started with HIVE_DEV_FOUNDER_CLI=1 writes a
  // founder token for the terminal that started it. Never in a packaged app; the peer check still refuses it from
  // inside any Principia session.
  if (sock && !app.isPackaged && process.env.HIVE_DEV_FOUNDER_CLI === '1') writeDevFounderToken(h.paths.userData, tokens)
  // §3.2: the `principia` launcher (this build's binary + CLI bundle), first on every session's PATH
  const cliScript = path.join(__dirname, 'principia-cli.js')
  const binDir = sock ? writeCliLauncher({ userData: h.paths.userData, execPath: process.execPath, cliScript, socketPath, log }) : null
  // §10: `principia mcp` next to the hive server in every session (and, hosted here, every cloud chat)
  setPrincipiaCli(binDir ? { execPath: process.execPath, script: cliScript } : null)
  // §3.2: every session / step spawn gets its own token in the env; it dies with its owner
  if (reaper && typeof reaper.addTagger === 'function') {
    reaper.addTagger((owner) => (sock && (owner.startsWith('s_') || owner.startsWith('st_')) ? { ...tokens.envFor(owner, socketPath), ...(binDir ? { [CLI_BIN_ENV]: binDir } : {}) } : {}))
    reaper.onOwnerEnd((owner) => tokens.revokeOwner(owner))
  }
  const prune = setInterval(() => {
    try {
      requests.prune()
      audit.prune()
      tokens.prune()
    } catch (e) {
      log.warn('commands: prune failed', { e: String(e) })
    }
  }, 6 * 3600_000)
  prune.unref?.()
  log.info('commands: layer up', { socket: sock ? socketPath : null, peerCheck: peerStatus })
  return {
    layer,
    tokens,
    pairing,
    socketPath,
    peerStatus,
    close: async () => {
      clearInterval(prune)
      push.stop()
      approvals.stop()
      setUiDispatch(null)
      setCommandLayer(null)
      setPrincipiaCli(null)
      await sock?.close()
    }
  }
}

/**
 * CLI-FIRST.md §1 rule 4: the principia-forum server (a Forum seat's step token) and the principia-browser server (a
 * browser grant) call through dispatch as their token's owner (its step or session), with that token's rate key. The
 * browser grant's tabs ride along (a conversation run's chat tabs); the browser tool's own answer (its images) comes
 * back as it was.
 */
export function routeServersThroughCommands(h: Hive, db: DB, layer: CommandLayer): void {
  h.forum?.useCommands(async (seat, tool, args, signal) => {
    const c = FORUM_TOOL_COMMANDS[tool]
    const ownerId = seat.stepId
    const caller = ownerId ? resolveOwnerCaller(db, ownerId) : null
    if (!c || !caller || !ownerId) return { status: 401, text: 'This step is not known to Principia (its Forum token ended)' }
    const r = await layer.call(
      { v: 1, command: c.path.split(' '), args: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {} },
      { kind: 'caller', caller, ownerId, signal, rate: `forum:${ownerId}` }
    )
    if (r.ok) {
      if (r.status === 'waiting_for_you') return { status: 200, text: `Waiting for the founder to approve this in Principia (approval ${r.approval.id}). Nothing ran yet.` }
      if (r.status === 'in_progress') return { status: 200, text: 'Still running.' }
      const text = (r.result as { text?: unknown } | null)?.text
      return { status: 200, text: typeof text === 'string' ? text : '' }
    }
    const status = r.error.code === 'internal' ? 500 : r.error.code === 'rate_limited' ? 429 : r.error.code === 'forbidden' || r.error.code === 'peer_refused' ? 403 : 400
    return { status, text: status === 500 ? `Forum error: ${r.error.message}` : r.error.message }
  })
  h.browser?.service.useCommands(async (g, tool, rawArgs) => {
    const fail = (text: string): BrowserToolResult => ({ content: [{ type: 'text', text }], isError: true })
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}
    const m = browserToolCommand(tool, args)
    if (!m) return fail(tool === 'browser_cookies' ? 'action is list or set (clearing is the founder\'s: principia browser cookies clear).' : `Unknown tool ${tool}`)
    const caller = resolveOwnerCaller(db, g.ownerId)
    if (!caller) return fail('This chat is not known to Principia. Restart it.')
    let raw: BrowserToolResult | null = null
    const r = await layer.call(
      { v: 1, command: m.path, args: m.args },
      { kind: 'caller', caller, ownerId: g.ownerId, rate: `browser:${g.ownerId}`, bound: { browserScope: g.sessionKey }, raw: (v) => void (raw = v as BrowserToolResult) }
    )
    if (raw) return raw
    if (!r.ok) return fail(r.error.hint ? `${r.error.message} (${r.error.hint})` : r.error.message)
    if (r.status === 'waiting_for_you') return { content: [{ type: 'text', text: `Waiting for the founder to approve this in Principia (approval ${r.approval.id}).` }] }
    if (r.status === 'in_progress') return { content: [{ type: 'text', text: 'Still running.' }] }
    const text = (r.result as { text?: unknown } | null)?.text
    return { content: [{ type: 'text', text: typeof text === 'string' ? text : '' }] }
  })
}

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
import { Approvals, cardDetail, type ApprovalView, type AskSink } from './approvals'
import { askRootFor } from './askRoot'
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

export interface CommandWiring {
  layer: CommandLayer
  tokens: Tokens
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
          insertAgent: (n) => {
            const made = live.insertAgent(n)
            h.onLiveEvent({ type: 'agent.updated', agent: made })
            return made
          }
        },
        sessionId,
        stepId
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
    openAsksOf: (id) => (h.live?.listOpenAsks() ?? []).filter((a) => a.sessionId === id).length,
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
  const requests = new Requests(db)
  const audit = new Audit(db, redact)
  const approvals = new Approvals(db)
  const limits = new Limits(db)
  // a fresh start: nothing from before the quit is still running
  tokens.revokeAllOwned()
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

  const takes = new Map<string, string[] | null>()
  const fields = new Map<string, Map<string, FieldKind> | null>()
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
    composites: makeComposites({ approvals, audit, requests, limits, appVersion: app.getVersion(), cli: cliHost(h), requestSchema, runtime: () => h.runtime?.host ?? null }),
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
      try {
        const all = h.company.listPassports({ includeArchived: false })
        const lower = q.trim().toLowerCase()
        const hits = all.filter((p) => p.id === q || p.name.toLowerCase() === lower || (lower === 'general' && p.id === PERSONAL_COMPANY_ID))
        return hits.length === 1 ? hits[0]!.id : null
      } catch {
        return null
      }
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
  setUiDispatch((channel, req, run) => layer.ui(channel, req, run))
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
    socketPath,
    peerStatus,
    close: async () => {
      clearInterval(prune)
      approvals.stop()
      setUiDispatch(null)
      setCommandLayer(null)
      setPrincipiaCli(null)
      await sock?.close()
    }
  }
}

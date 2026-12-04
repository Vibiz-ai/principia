/**
 * CLI-FIRST.md §1.1 wire: builds the command layer over the registered handlers and points every client at it: the
 * window's IPC (founder/ui), the phone (founder/phone), the local socket (session tokens). Tokens are minted into every
 * spawn's env through the reaper's tag and die with their owner. Failure here leaves Principia working as before.
 */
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
import { companyPath } from './schemaShape'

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
  const layer = new CommandLayer({
    db,
    invoke: (channel, req) => invokeLocal(channel, req as never),
    parse: (channel, raw) => parseRequest(channel, raw),
    takesCompany: (channel: InvokeChannel) => {
      if (!takes.has(channel)) takes.set(channel, companyPath(REQUEST_SCHEMAS[channel] as unknown as z.ZodType))
      return takes.get(channel) ?? null
    },
    scopeHost: dbScopeHost(db),
    tokens,
    approvals,
    requests,
    audit,
    limits,
    composites: makeComposites({ approvals, audit, requests, limits, appVersion: app.getVersion() }),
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
    peerCheck: peerStatus === 'ok' && reaper ? makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p) }, { log }) : null,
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
    sock = await startCommandSocket({ path: socketPath, peerCred, log, handle: (env, peerPid) => layer.call(env, { kind: 'socket', token: env.token ?? null, peerPid: peerStatus === 'ok' ? peerPid : undefined }) })
  } catch (e) {
    log.error('commands: socket unavailable', { path: socketPath, e: String(e) })
  }
  // §3.2: every session / step spawn gets its own token in the env; it dies with its owner
  if (reaper && typeof reaper.addTagger === 'function') {
    reaper.addTagger((owner) => (sock && (owner.startsWith('s_') || owner.startsWith('st_')) ? tokens.envFor(owner, socketPath) : {}))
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
      await sock?.close()
    }
  }
}

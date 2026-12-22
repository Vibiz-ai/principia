/**
 * People wired into principiad (spec §4): the People module (people/) gets principiad's approvals, inbox, agents
 * and audit through its ports, and principiad gets People's commands, share tokens, the mailbox poll and push.
 *
 *  - identity: the server's one identity (Devices.keyPairs), so pairing, the tunnel and peer envelopes share keys
 *  - mailbox: the relay's (config.relayUrl); without a relay, peer messages fail with `unavailable`
 *  - peer_request approvals are decided in principiad's approvals; the decision goes to People.onApprovalDecided
 *  - a sandboxed agent that ends (report or exit) sends its answer back (People.onSandboxedAgentEnded)
 *  - push.register stores the device's token at the relay; every new inbox item sends a content-free push
 */
import { newId, PrincipiaError, type Actor, type Agent, type Approval, type PeerEnvelope } from '@principia/protocol'
import type { Caller } from './auth.ts'
import type { Services } from './handlers.ts'
import { git } from './git.ts'
import { iso, json } from './util.ts'
import { serverIdOf, type Identity } from './people/crypto.ts'
import { type Mailbox, RelayMailbox } from './people/mailbox.ts'
import { People, type PeopleDeps } from './people/people.ts'
import { peopleHandlers } from './people/handlers.ts'
import type { SandboxConfig } from './people/sandbox.ts'
import type { SqlDb } from './people/store.ts'
import type { PeopleApi, PeopleHandlers } from './plugins.ts'
import { RelayClient, type FetchLike } from './relay-client.ts'

export interface PeopleWiringOptions {
  sandbox: SandboxConfig
  /** start of Watch / Work-here guest links, e.g. https://<tailnet host>/guest */
  shareBase?: string | null
  inviteBase?: string
  /** tests: an in-memory mailbox / relay */
  mailbox?: (identity: Identity) => Mailbox
  relayFetch?: FetchLike
  planSandbox?: PeopleDeps['planSandbox']
}

class NoRelayMailbox implements Mailbox {
  private fail(): never {
    throw new PrincipiaError('unavailable', 'no relay is configured (PRINCIPIA_RELAY_URL): peer messages cannot travel')
  }
  async put(_to: unknown, _e: PeerEnvelope): Promise<void> {
    this.fail()
  }
  async fetch(): Promise<{ envelopes: { seq: number; envelope: unknown }[]; next: number | null }> {
    return { envelopes: [], next: null }
  }
  async ack(): Promise<void> {}
}

const PEER_WORKTREES = `CREATE TABLE IF NOT EXISTS people_worktrees (
  contact_id TEXT NOT NULL, to_agent TEXT NOT NULL, worktree_id TEXT NOT NULL, PRIMARY KEY (contact_id, to_agent)
)`

export function wirePeople(o: PeopleWiringOptions): (s: Services) => PeopleApi {
  return (s) => {
    const { core } = s
    const keys = s.devices.keyPairs()
    const pub = s.devices.identity()
    const identity: Identity = { name: pub.name, sign: keys.sign, box: keys.box, relayUrl: pub.relayUrl, serverId: serverIdOf(keys.sign.publicKey) }
    const mailbox = o.mailbox ? o.mailbox(identity) : identity.relayUrl ? new RelayMailbox(identity) : new NoRelayMailbox()
    const relay = identity.relayUrl ? new RelayClient({ relayUrl: identity.relayUrl, signer: keys.sign, serverId: pub.serverId, ...(o.relayFetch ? { fetchImpl: o.relayFetch } : {}) }) : null
    core.db.raw.exec(PEER_WORKTREES)

    const audit: PeopleDeps['audit'] = (e) => {
      try {
        core.db.run(
          `INSERT INTO audit(id, at, actor, actor_kind, cmd, args, outcome, error_code, idempotency_key, approval_id)
           VALUES (:id, :at, :actor, :kind, :cmd, :args, :outcome, :code, NULL, :approvalId)`,
          {
            id: newId('audit', core.clock.now()),
            at: iso(core.clock.now()),
            actor: json(e.actor),
            kind: (e.actor as Actor).kind,
            cmd: e.cmd,
            args: e.args === undefined ? null : json(core.redactor.args(e.cmd, e.args)),
            outcome: e.outcome,
            code: e.errorCode,
            approvalId: e.approvalId,
          },
        )
      } catch (err) {
        core.log.error('people audit write failed', { cmd: e.cmd, error: err })
      }
    }

    /** the newest non-sandboxed agent with this name (names are stable across restarts) */
    const agentByName = (name: string): Agent | null => {
      const r = core.db.get<{ id: string }>(`SELECT id FROM agents WHERE name = :name AND sandboxed = 0 ORDER BY created_at DESC LIMIT 1`, { name })
      return r ? s.agents.get(r.id) : null
    }

    const people = new People({
      db: core.db.raw as unknown as SqlDb,
      identity,
      mailbox,
      sandbox: o.sandbox,
      shareBase: o.shareBase ?? null,
      ...(o.inviteBase ? { inviteBase: o.inviteBase } : {}),
      ...(o.planSandbox ? { planSandbox: o.planSandbox } : {}),
      now: () => core.clock.now(),
      audit,
      approvals: {
        async createPeerRequest(a) {
          const ttlMs = Math.max(60_000, Date.parse(a.expiresAt) - core.clock.now())
          const ap = s.approvals.create({ kind: 'peer_request', risky: false, contactId: a.contactId, cmd: 'peer.request', title: a.title, detail: a.detail, ttlMs, skipInbox: true })
          return { approvalId: ap.id }
        },
        async cancel(approvalId, reason) {
          s.approvals.cancel(approvalId, reason)
        },
      },
      inbox: {
        async add(item) {
          s.inbox.create(item)
        },
      },
      agents: {
        async agentName(agentId) {
          try {
            return s.agents.get(agentId).name
          } catch {
            return null
          }
        },
        async prepareSharedWorktree(p) {
          const target = agentByName(p.toAgent)
          if (!target) throw new PrincipiaError('not_found', `no agent named ${p.toAgent}`)
          // the worktree holds only the paths the owner shared with this contact (sparse checkout; none by default),
          // set again before every run so a policy change applies to the next request
          const narrow = async (path: string) => {
            const patterns = p.sharedPaths.length ? p.sharedPaths : ['!/*']
            await git(['sparse-checkout', 'set', '--no-cone', ...patterns], path)
          }
          const row = core.db.get<{ worktree_id: string }>('SELECT worktree_id FROM people_worktrees WHERE contact_id = :c AND to_agent = :a', { c: p.contactId, a: p.toAgent })
          if (row) {
            try {
              const wt = s.worktrees.get(row.worktree_id)
              if (!wt.removedAt && !s.worktrees.liveAgentIn(wt.id)) {
                await narrow(wt.path)
                return { projectId: wt.projectId, path: wt.path }
              }
            } catch {
              /* gone: make a new one */
            }
          }
          const wt = await s.worktrees.create({ projectId: target.projectId, hint: `peer-${p.contactName}` })
          core.db.run('INSERT OR REPLACE INTO people_worktrees(contact_id, to_agent, worktree_id) VALUES (:c, :a, :w)', { c: p.contactId, a: p.toAgent, w: wt.id })
          await narrow(wt.path)
          return { projectId: wt.projectId, path: wt.path }
        },
        async launchSandboxed(p) {
          const wtId = core.db.get<{ id: string }>('SELECT id FROM worktrees WHERE path = :p AND removed_at IS NULL', { p: p.worktreePath })?.id
          if (!wtId) throw new PrincipiaError('not_found', 'the shared worktree is gone')
          const a = await s.agents.launch({
            projectId: p.projectId,
            prompt: p.prompt,
            name: p.name,
            cli: 'claude',
            worktree: wtId,
            origin: p.origin,
            sandboxed: true,
            trigger: 'peer',
            // the dedicated model credential for sandboxed runs comes from principiad's own env (never a project's)
            sandboxSpawn: (agentEnv) => {
              const model: Record<string, string> = {}
              for (const k of o.sandbox.modelEnvKeys ?? []) if (process.env[k]) model[k] = process.env[k]!
              return p.spawn({ ...agentEnv, ...model })
            },
          })
          return { agentId: a.id }
        },
        async stop(agentId, reason) {
          await s.agents.stopAgent(agentId, { state: 'failed', detail: reason })
        },
      },
    })

    // approvals of peer requests -> People
    s.approvals.onDecided((a: Approval) => {
      if (a.kind !== 'peer_request') return
      const d = a.status === 'approved' ? 'approve' : a.status === 'denied' ? 'deny' : a.status === 'expired' ? 'expired' : 'canceled'
      void people.onApprovalDecided(a.id, d).catch((e) => core.log.error('peer approval handling failed', { approvalId: a.id, error: e }))
    })
    // a sandboxed agent's end -> its answer goes back to the coworker
    s.agents.onEnded((a: Agent) => {
      if (!a.sandboxed || a.origin.kind !== 'peer') return
      const status = a.state === 'done' ? 'done' : 'failed'
      const text = a.report ?? a.stateDetail ?? (status === 'done' ? 'Done (no summary).' : 'The run ended without an answer.')
      void people.onSandboxedAgentEnded(a.id, { status, text }).catch((e) => core.log.error('peer reply failed', { agentId: a.id, error: e }))
    })
    // content-free push on every new inbox item (the inbox is the truth; push is a nudge)
    if (relay) {
      core.bus.subscribe((ev) => {
        if (ev.body.type !== 'inbox.created') return
        const badge = s.inbox.unresolvedCount()
        // the relay drops a token Apple refused (or never had one): stop pushing to it; the phone registers again on launch
        const forget = (deviceId: string) => {
          core.db.run('UPDATE devices SET push_registered = 0 WHERE id = :id', { id: deviceId })
          core.bus.publish({ type: 'device.updated', device: s.devices.get(deviceId) })
        }
        for (const d of s.devices.list(false)) {
          if (!d.pushRegistered) continue
          void relay.send(d.id, badge).then(
            (r) => {
              if (!r.sent && r.reason === 'unregistered') forget(d.id)
            },
            (e) => {
              if (PrincipiaError.from(e).code === 'not_found') forget(d.id)
              else core.log.warn('push failed', { deviceId: d.id, error: e })
            },
          )
        }
      })
    }

    const agentIdOf = (c: Caller): string | null => (c.kind === 'agent' ? c.agent.id : null)
    const handlers: PeopleHandlers = {
      ...peopleHandlers<Caller>(people, agentIdOf),
      async 'push.register'(args, caller) {
        if (caller.kind !== 'owner' || !caller.deviceId) throw new PrincipiaError('forbidden', 'only a paired device registers its push token')
        if (!relay) throw new PrincipiaError('unavailable', 'no relay is configured (PRINCIPIA_RELAY_URL)')
        await relay.register(caller.deviceId, args.provider, args.token)
        core.db.run('UPDATE devices SET push_registered = 1 WHERE id = :id', { id: caller.deviceId })
        core.bus.publish({ type: 'device.updated', device: s.devices.get(caller.deviceId) })
        return { ok: true as const }
      },
    }

    return {
      handlers,
      shareByToken(token) {
        try {
          return people.authorizeShare(token, 'watch').share
        } catch (e) {
          const code = PrincipiaError.from(e).code
          return code === 'revoked' ? 'revoked' : null
        }
      },
      guestRelays: {
        list: () => people.guestRelayList(),
        get: (guestId) => people.authorizeGuestRelay(guestId),
      },
      async poll() {
        await people.poll()
      },
      people,
    }
  }
}

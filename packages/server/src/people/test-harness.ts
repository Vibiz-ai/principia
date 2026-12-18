/** Test-only: an in-memory relay mailbox and recording fakes for the ports, so two People instances can talk. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PeerEnvelope, ServerIdentity } from '@principia/protocol'
import { loadOrCreateIdentity, type Identity } from './crypto.ts'
import type { Mailbox, MailboxBatch } from './mailbox.ts'
import { People, type CodeDirectory, type PeopleDeps } from './people.ts'
import type { SandboxConfig, SandboxPlan } from './sandbox.ts'
import type { SqlDb } from './store.ts'

export class MemoryRelay {
  boxes = new Map<string, { seq: number; envelope: unknown }[]>()
  seq = 0
  down = false
  codes = new Map<string, ServerIdentity>()
  mailboxFor(me: Identity): Mailbox {
    const relay = this
    return {
      async put(to: ServerIdentity, envelope: PeerEnvelope) {
        if (relay.down) throw new Error('relay down')
        relay.inject(to.signPublicKey, envelope)
      },
      async fetch(after: number | null): Promise<MailboxBatch> {
        const box = relay.boxes.get(me.sign.publicKey) ?? []
        return { envelopes: box.filter((e) => after === null || e.seq > after), next: null }
      },
      async ack(seqs: number[]) {
        const box = relay.boxes.get(me.sign.publicKey) ?? []
        relay.boxes.set(me.sign.publicKey, box.filter((e) => !seqs.includes(e.seq)))
      },
    }
  }
  inject(recipient: string, envelope: unknown) {
    const box = this.boxes.get(recipient) ?? []
    box.push({ seq: ++this.seq, envelope })
    this.boxes.set(recipient, box)
  }
  directory(): CodeDirectory {
    return {
      publish: async (h, id) => void this.codes.set(h, id),
      resolve: async (h) => this.codes.get(h) ?? null,
    }
  }
}

export interface Recorded {
  approvals: { approvalId: string; contactId: string; title: string; detail: string }[]
  canceled: string[]
  inbox: { kind: string; title: string; body: string; approvalId: string | null; agentId: string | null }[]
  launches: { name: string; prompt: string; worktreePath: string; spawnEnv: Record<string, string> | null; spawnArgs: string[] | null }[]
  stopped: string[]
  audit: { cmd: string; outcome: string; args: unknown }[]
}

export function makeServer(relay: MemoryRelay, name: string, opts: { now?: () => number; sandboxOk?: boolean; projectEnv?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'people-'))
  const identity = loadOrCreateIdentity(join(dir, 'identity.json'), { name, relayUrl: `https://relay.test/${name}` })
  const db = new DatabaseSync(':memory:') as unknown as SqlDb
  const rec: Recorded = { approvals: [], canceled: [], inbox: [], launches: [], stopped: [], audit: [] }
  let n = 0
  const sandbox: SandboxConfig = { cliFile: 'claude', cliArgs: [], modelEnvKeys: ['ANTHROPIC_API_KEY'] }
  const fakePlan = (_cfg: SandboxConfig, wt: string, env: Record<string, string>): SandboxPlan =>
    opts.sandboxOk === false ? { ok: false, reason: 'bubblewrap (bwrap) is not installed' } : { ok: true, spawn: { file: '/usr/bin/bwrap', args: ['--bind', wt, '/work'], cwd: wt, env } }
  const deps: PeopleDeps = {
    db,
    identity,
    mailbox: relay.mailboxFor(identity),
    codeDirectory: relay.directory(),
    shareBase: `https://${name}.example/guest`,
    sandbox,
    planSandbox: fakePlan,
    ...(opts.now ? { now: opts.now } : {}),
    approvals: {
      async createPeerRequest(a) {
        const approvalId = `apv_${String(++n).padStart(26, '0')}`
        rec.approvals.push({ approvalId, ...a })
        return { approvalId }
      },
      async cancel(id) {
        rec.canceled.push(id)
      },
    },
    inbox: { add: async (i) => void rec.inbox.push(i) },
    agents: {
      agentName: async (id) => (id.startsWith('agt_') ? 'helper' : null),
      prepareSharedWorktree: async (p) => ({ projectId: 'prj_01', path: join(dir, 'shared', p.contactId) }),
      async launchSandboxed(p) {
        // principiad passes the agent's own env; a careless caller might pass project secrets too
        const spawn = p.spawn({ PRINCIPIA_TOKEN: 'agent-token', ...(opts.projectEnv ?? {}) })
        rec.launches.push({ name: p.name, prompt: p.prompt, worktreePath: p.worktreePath, spawnEnv: spawn.env, spawnArgs: spawn.args })
        return { agentId: `agt_${String(++n).padStart(26, '0')}` }
      },
      stop: async (id) => void rec.stopped.push(id),
    },
    audit: (e) => void rec.audit.push({ cmd: e.cmd, outcome: e.outcome, args: e.args }),
  }
  return { people: new People(deps), identity, rec, db, dir }
}

/** A connects to B through a link invite; returns both sides' contact ids. */
export async function connect(a: ReturnType<typeof makeServer>, b: ReturnType<typeof makeServer>) {
  const inv = await a.people.inviteCreate({ kind: 'link' })
  const aOnB = await b.people.inviteAccept({ invite: inv.value })
  await a.people.poll()
  const bOnA = (await a.people.contactList({ includeRevoked: false })).items.find((c) => c.identity.signPublicKey === b.identity.sign.publicKey)!
  return { aOnB, bOnA, invite: inv }
}

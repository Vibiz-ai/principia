/**
 * People: coworkers connected server to server (spec §4).
 *
 * This class owns the people_* tables and the peer protocol. principiad wires it in through the ports below
 * (approvals, inbox, agents, audit) and calls:
 *  - the command methods (invite.*, contact.*, peer.*, share.*) from its handler table (see handlers.ts)
 *  - poll() on a timer to read the relay mailbox (and resend outgoing messages that failed)
 *  - onApprovalDecided() when a peer_request approval is decided or expires
 *  - onSandboxedAgentEnded() when a sandboxed agent it launched reports or exits
 *  - authorizeShare() to check a Watch / Work-here token on guest requests
 *
 * UNTRUSTED TEXT. Everything a peer sends (request text, reply text, names, share URLs) is untrusted. It is stored and
 * shown in full, never executed without an owner approval (requireApproval=false is refused), and only ever reaches a
 * sandboxed agent (sandbox.ts) that sees one shared worktree and no secrets. Replies are shown in the inbox only;
 * they are never fed to an agent automatically.
 */
import {
  ContactPolicy,
  MAILBOX_RATE_PER_HOUR,
  GUEST_LINK_PATH,
  newId,
  PrincipiaError,
  type Actor,
  type ArgsOf,
  type Contact,
  type InboxKind,
  type Invite,
  type Origin,
  type PeerEnvelope,
  type PeerMessage,
  type PeerPayload,
  type ResultOf,
  type ServerIdentity,
  type Share,
} from '@principia/protocol'
import {
  b64u,
  EnvelopeError,
  fingerprint,
  fromB64u,
  guestBoxPublicKey,
  hashSecret,
  identityIsConsistent,
  openEnvelope,
  publicIdentity,
  randomToken,
  sealEnvelope,
  type Identity,
} from './crypto.ts'
import type { Mailbox } from './mailbox.ts'
import { planSandbox, sandboxEnv, sandboxPrompt, type SandboxConfig, type SandboxPlan, type SandboxSpawn } from './sandbox.ts'
import { contactFromRow, messageFromRow, migratePeople, PEOPLE_SCHEMA, RateLimiter, shareFromRow, type SqlDb } from './store.ts'

// ---- ports (implemented by principiad) ------------------------------------------------------------------------------

export interface ApprovalsPort {
  /** create a pending `peer_request` approval (risky: false); `detail` is the whole untrusted text, never cut */
  createPeerRequest(a: { contactId: string; title: string; detail: string; expiresAt: string }): Promise<{ approvalId: string }>
  /** cancel a pending approval (contact revoked) */
  cancel(approvalId: string, reason: string): Promise<void>
}

export interface InboxPort {
  add(item: { kind: InboxKind; title: string; body: string; contactId: string | null; approvalId: string | null; agentId: string | null }): Promise<void>
}

export interface AgentsPort {
  /** the agent's name, or null when there is no such agent */
  agentName(agentId: string): Promise<string | null>
  /**
   * The worktree a contact's approved requests run in (one per contact and target agent, created on first use, holding
   * only what the owner chose to share: the contact policy's sharedPaths). Must not be a project's main checkout.
   */
  prepareSharedWorktree(p: { contactId: string; contactName: string; toAgent: string; sharedPaths: string[] }): Promise<{ projectId: string; path: string }>
  /**
   * Launch a sandboxed agent (Agent.sandboxed = true, no project env). principiad creates the agent and its token,
   * then calls `spawn(agentEnv)` for the exact process to start through the daemon (with a memory cap), and sends
   * `prompt` as the first message.
   */
  launchSandboxed(p: {
    projectId: string
    worktreePath: string
    name: string
    origin: Extract<Origin, { kind: 'peer' }>
    prompt: string
    spawn: (agentEnv: Record<string, string>) => SandboxSpawn
  }): Promise<{ agentId: string }>
  stop(agentId: string, reason: string): Promise<void>
}

export interface AuditPort {
  (e: { actor: Actor; cmd: string; args: unknown; outcome: 'ok' | 'error' | 'refused' | 'pending_approval'; errorCode: string | null; approvalId: string | null }): void
}

/**
 * Where a short invite code finds the inviter's identity. CONTRACT GAP: the relay has no such directory yet; without
 * one, codes cannot be redeemed (links carry the identity and always work). Keys are hashes of the code.
 */
export interface CodeDirectory {
  publish(codeHash: string, identity: ServerIdentity, expiresAt: string): Promise<void>
  resolve(codeHash: string): Promise<ServerIdentity | null>
}

export interface PeopleDeps {
  db: SqlDb
  identity: Identity
  mailbox: Mailbox
  approvals: ApprovalsPort
  inbox: InboxPort
  agents: AgentsPort
  audit: AuditPort
  sandbox: SandboxConfig
  codeDirectory?: CodeDirectory | null
  /** start of invite links (default principia://invite) */
  inviteBase?: string
  /**
   * start of Watch / Work-here links when principiad itself is reachable there (the web client's guest URL). Without
   * it, links go through the relay (identity.relayUrl); with neither, shares fail.
   */
  shareBase?: string | null
  now?: () => number
  /** injectable for tests; defaults to sandbox.ts planSandbox */
  planSandbox?: (cfg: SandboxConfig, worktreePath: string, env: Record<string, string>) => SandboxPlan
}

// ---- limits ---------------------------------------------------------------------------------------------------------

const HOUR = 3600_000
export const INVITE_TTL_MS = { link: 24 * HOUR, code: HOUR } as const
export const INVITE_CREATE_PER_HOUR = 20
/** failed invite redemptions (wrong/expired/used secret) accepted per hour before all redemptions pause */
export const INVITE_FAILS_PER_HOUR = 10
export const PEER_REQUEST_APPROVAL_TTL_MS = 72 * HOUR
const SEEN_RETENTION_MS = 9 * 24 * HOUR
const MAX_REQUEST_ID = 128
const POLL_MAX_PAGES = 10

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const DEFAULT_POLICY: ContactPolicy = ContactPolicy.parse({ agents: [] })

/** A peer-supplied name: no control characters, at most 80 chars, never empty. */
export function cleanName(s: string): string {
  const out = s.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
  return out || 'coworker'
}

export function normalizeCode(s: string): string | null {
  const t = s.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(t) ? t : null
}

function newCode(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8))
  let out = ''
  for (const b of bytes) out += CODE_ALPHABET[b % 32]
  return out
}

interface LinkBody {
  v: 1
  identity: ServerIdentity
  secret: string
}

const iso = (ms: number): string => new Date(ms).toISOString()
const clip = (s: string, n: number): string => (s.length <= n ? s : s.slice(0, n - 1) + '…')

export class People {
  private readonly d: PeopleDeps
  private readonly db: SqlDb
  private readonly rate: RateLimiter
  private readonly now: () => number

  constructor(deps: PeopleDeps) {
    this.d = deps
    this.db = deps.db
    this.db.exec(PEOPLE_SCHEMA)
    migratePeople(this.db)
    this.rate = new RateLimiter(this.db)
    this.now = deps.now ?? Date.now
  }

  /** This server's public identity and its fingerprint (read it to a coworker to rule out a man in the middle). */
  identity(): ServerIdentity & { fingerprint: string } {
    const id = publicIdentity(this.d.identity)
    return { ...id, fingerprint: fingerprint(id) }
  }

  // ---- invites -------------------------------------------------------------------------------------------------------

  async inviteCreate(args: ArgsOf<'invite.create'>): Promise<ResultOf<'invite.create'>> {
    const now = this.now()
    if (!this.rate.take('invite_create', INVITE_CREATE_PER_HOUR, HOUR, now)) throw new PrincipiaError('rate_limited', 'too many invites this hour')
    const kind = args.kind
    const id = newId('invite', now)
    const expiresAt = iso(now + INVITE_TTL_MS[kind])
    let secret: string
    let value: string
    if (kind === 'link') {
      secret = randomToken(32)
      const body: LinkBody = { v: 1, identity: publicIdentity(this.d.identity), secret }
      value = `${this.d.inviteBase ?? 'principia://invite'}#${b64u(Buffer.from(JSON.stringify(body)))}`
    } else {
      if (!this.d.codeDirectory) {
        throw new PrincipiaError('unavailable', 'short codes need an invite directory on the relay', { hint: 'use a link invite' })
      }
      secret = newCode()
      value = `${secret.slice(0, 4)}-${secret.slice(4)}`
      await this.d.codeDirectory.publish(hashSecret('invite-code-dir', secret), publicIdentity(this.d.identity), expiresAt)
    }
    this.db
      .prepare('INSERT INTO people_invites (id, kind, secret_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, kind, hashSecret('invite', secret), iso(now), expiresAt)
    return { id, kind, value, expiresAt, usedAt: null, usedBy: null } satisfies Invite
  }

  /** Redeem a coworker's link or code: add them as a contact and tell them (invite_accept) so they add us. */
  async inviteAccept(args: ArgsOf<'invite.accept'>): Promise<ResultOf<'invite.accept'>> {
    const { identity: inviter, secret } = await this.parseInvite(args.invite)
    if (inviter.signPublicKey === this.d.identity.sign.publicKey) throw new PrincipiaError('conflict', 'that invite is your own')
    const now = this.now()
    const existing = this.contactBySignKey(inviter.signPublicKey)
    if (existing && !existing.revokedAt) throw new PrincipiaError('conflict', `already a contact (${existing.name})`)
    const name = cleanName(args.name ?? inviter.name)
    const contactId = existing?.id ?? newId('contact', now)
    if (existing) {
      this.db
        .prepare('UPDATE people_contacts SET name = ?, server_id = ?, identity_name = ?, box_key = ?, relay_url = ?, revoked_at = NULL, revoked_by = NULL WHERE id = ?')
        .run(name, inviter.serverId, cleanName(inviter.name), inviter.boxPublicKey, inviter.relayUrl, contactId)
    } else {
      this.insertContact(contactId, name, inviter, now)
    }
    const payload: PeerPayload = { kind: 'invite_accept', inviteSecret: secret, identity: publicIdentity(this.d.identity), name: this.d.identity.name }
    try {
      await this.d.mailbox.put(inviter, sealEnvelope(this.d.identity, inviter, payload, new Date(now)))
    } catch (e) {
      if (existing) this.db.prepare("UPDATE people_contacts SET revoked_at = ?, revoked_by = 'owner' WHERE id = ?").run(existing.revokedAt, contactId)
      else this.db.prepare('DELETE FROM people_contacts WHERE id = ?').run(contactId)
      throw new PrincipiaError('unavailable', `could not reach the coworker's relay: ${(e as Error).message}`)
    }
    // the stored copy never keeps the secret
    this.storeMessage(contactId, 'out', { ...payload, inviteSecret: '[redacted]' }, 'sent', null, now)
    return this.mustContact(contactId)
  }

  private async parseInvite(raw: string): Promise<{ identity: ServerIdentity; secret: string }> {
    const hash = raw.indexOf('#')
    if (hash >= 0) {
      let body: LinkBody
      try {
        body = JSON.parse(fromB64u(raw.slice(hash + 1)).toString('utf8')) as LinkBody
      } catch {
        throw new PrincipiaError('invalid_args', 'that invite link is damaged')
      }
      if (body?.v !== 1 || typeof body.secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.secret) || !identityIsConsistent(body.identity)) {
        throw new PrincipiaError('invalid_args', 'that invite link is damaged')
      }
      return { identity: body.identity, secret: body.secret }
    }
    const code = normalizeCode(raw)
    if (!code) throw new PrincipiaError('invalid_args', 'expected an invite link or an 8-character code')
    if (!this.d.codeDirectory) throw new PrincipiaError('unavailable', 'short codes need an invite directory on the relay', { hint: 'ask for a link invite' })
    const identity = await this.d.codeDirectory.resolve(hashSecret('invite-code-dir', code))
    if (!identity || !identityIsConsistent(identity)) throw new PrincipiaError('not_found', 'no invite with that code (it may have expired)')
    return { identity, secret: code }
  }

  /** The inviter's side of a redemption. Returns the new contact, or null (refused; audited). */
  private async redeemInvite(env: PeerEnvelope, p: Extract<PeerPayload, { kind: 'invite_accept' }>, now: number): Promise<Contact | null> {
    const refuse = (why: string, countAsFail: boolean): null => {
      if (countAsFail) this.rate.hit('invite_fail', now)
      this.d.audit({ actor: { kind: 'system' }, cmd: 'peer.in.invite_accept', args: { from: env.from, why }, outcome: 'refused', errorCode: 'forbidden', approvalId: null })
      return null
    }
    if (this.rate.count('invite_fail', HOUR, now) >= INVITE_FAILS_PER_HOUR) return refuse('too many failed redemptions this hour', false)
    if (!identityIsConsistent(p.identity) || p.identity.signPublicKey !== env.from) return refuse('identity does not match the sender', true)
    const existing = this.contactBySignKey(env.from)
    if (existing && !existing.revokedAt) return refuse('already a contact', false)
    const invite = this.db.prepare('SELECT * FROM people_invites WHERE secret_hash = ?').get(hashSecret('invite', p.inviteSecret)) as Record<string, string> | undefined
    if (!invite) return refuse('unknown invite', true)
    if (invite.used_at) return refuse('invite already used', true)
    if (Date.parse(invite.expires_at!) <= now) return refuse('invite expired', true)
    const contactId = existing?.id ?? newId('contact', now)
    // one use: the conditional update is what makes it single-use even if two redemptions race
    const won = this.db.prepare('UPDATE people_invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL').run(iso(now), contactId, invite.id) as { changes?: number | bigint }
    if (Number(won.changes ?? 0) !== 1) return refuse('invite already used', true)
    const name = cleanName(p.name || p.identity.name)
    if (existing) {
      this.db
        .prepare('UPDATE people_contacts SET name = ?, server_id = ?, identity_name = ?, box_key = ?, relay_url = ?, policy = ?, revoked_at = NULL, revoked_by = NULL WHERE id = ?')
        .run(name, p.identity.serverId, cleanName(p.identity.name), p.identity.boxPublicKey, p.identity.relayUrl, JSON.stringify(DEFAULT_POLICY), contactId)
    } else {
      this.insertContact(contactId, name, p.identity, now)
    }
    const contact = this.mustContact(contactId)
    this.d.audit({ actor: { kind: 'peer', contactId }, cmd: 'peer.in.invite_accept', args: { inviteId: invite.id }, outcome: 'ok', errorCode: null, approvalId: null })
    await this.d.inbox.add({
      kind: 'info',
      title: clip(`${name} accepted your invite`, 200),
      body: `${name} is now a contact. They may message none of your agents until you allow some (contact.update).\nFingerprint: ${fingerprint(p.identity)}`,
      contactId,
      approvalId: null,
      agentId: null,
    })
    return contact
  }

  // ---- contacts ------------------------------------------------------------------------------------------------------

  async contactList(args: ArgsOf<'contact.list'>): Promise<ResultOf<'contact.list'>> {
    const rows = this.db.prepare(`SELECT * FROM people_contacts ${args.includeRevoked ? '' : 'WHERE revoked_at IS NULL'} ORDER BY added_at`).all()
    return { items: rows.map((r) => contactFromRow(r as Record<string, unknown>)) }
  }

  async contactGet(args: ArgsOf<'contact.get'>): Promise<ResultOf<'contact.get'>> {
    return this.mustContact(args.contactId)
  }

  async contactUpdate(args: ArgsOf<'contact.update'>): Promise<ResultOf<'contact.update'>> {
    const c = this.mustContact(args.contactId)
    if (c.revokedAt) throw new PrincipiaError('revoked', 'this contact is revoked')
    // the contract only allows true; this guards callers that bypass the schema
    if ((args.policy as { requireApproval?: boolean } | undefined)?.requireApproval === false) {
      throw new PrincipiaError('forbidden', 'peer requests always wait for your approval', { hint: 'requests from coworkers are untrusted text' })
    }
    const policy = ContactPolicy.parse({ ...c.policy, ...stripUndefined(args.policy ?? {}), requireApproval: true })
    this.db.prepare('UPDATE people_contacts SET name = ?, policy = ? WHERE id = ?').run(args.name ? cleanName(args.name) : c.name, JSON.stringify(policy), c.id)
    return this.mustContact(c.id)
  }

  /** Revoke: refuse everything from them, end their shares and pending requests, stop their running work, tell them. */
  async contactRevoke(args: ArgsOf<'contact.revoke'>): Promise<ResultOf<'contact.revoke'>> {
    const c = this.mustContact(args.contactId)
    if (c.revokedAt) return c
    const now = this.now()
    await this.endContact(c, 'owner', now)
    await this.send(c, { kind: 'revoke' }, now, { allowRevoked: true })
    return this.mustContact(c.id)
  }

  private async endContact(c: Contact, by: 'owner' | 'peer', now: number): Promise<void> {
    this.db.prepare('UPDATE people_contacts SET revoked_at = ?, revoked_by = ? WHERE id = ?').run(iso(now), by, c.id)
    this.db.prepare('UPDATE people_shares SET revoked_at = ? WHERE contact_id = ? AND revoked_at IS NULL').run(iso(now), c.id)
    const open = this.db
      .prepare("SELECT * FROM people_messages WHERE contact_id = ? AND direction = 'in' AND status IN ('pending', 'approved', 'running')")
      .all(c.id)
      .map((r) => messageFromRow(r as Record<string, unknown>))
    for (const m of open) {
      this.setStatus(m.id, 'denied', now)
      if (m.status === 'pending' && m.approvalId) await this.d.approvals.cancel(m.approvalId, 'contact revoked')
      if (m.status === 'running' && m.agentId) await this.d.agents.stop(m.agentId, 'contact revoked')
    }
    this.d.audit({ actor: by === 'owner' ? { kind: 'owner', deviceId: null } : { kind: 'peer', contactId: c.id }, cmd: 'contact.revoke', args: { contactId: c.id, by }, outcome: 'ok', errorCode: null, approvalId: null })
  }

  // ---- peer messages -------------------------------------------------------------------------------------------------

  /** Ask a contact's agent. `from` is the calling agent, so the reply's inbox item points at it. */
  async peerSend(args: ArgsOf<'peer.send'>, from: { agentId: string | null } = { agentId: null }): Promise<ResultOf<'peer.send'>> {
    const c = this.mustContact(args.contactId)
    if (c.revokedAt) throw new PrincipiaError('revoked', 'this contact is revoked')
    const now = this.now()
    if (!this.rate.take(`out:${c.id}`, MAILBOX_RATE_PER_HOUR, HOUR, now)) throw new PrincipiaError('rate_limited', 'too many messages to this contact this hour')
    const payload: PeerPayload = { kind: 'request', requestId: randomToken(16), toAgent: args.toAgent, text: args.text }
    return this.send(c, payload, now, { agentId: from.agentId })
  }

  async peerList(args: ArgsOf<'peer.list'>): Promise<ResultOf<'peer.list'>> {
    const where: string[] = []
    const params: unknown[] = []
    if (args.contactId) (where.push('contact_id = ?'), params.push(args.contactId))
    if (args.direction) (where.push('direction = ?'), params.push(args.direction))
    if (args.cursor) (where.push('id < ?'), params.push(args.cursor))
    const rows = this.db
      .prepare(`SELECT * FROM people_messages ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`)
      .all(...params, args.limit + 1)
    const items = rows.slice(0, args.limit).map((r) => messageFromRow(r as Record<string, unknown>))
    return { items, next: rows.length > args.limit ? items[items.length - 1]!.id : null }
  }

  /** Seal, store and put one outgoing payload. A failed put leaves status `failed`; poll() resends it. */
  private async send(c: Contact, payload: PeerPayload, now: number, opts: { agentId?: string | null; allowRevoked?: boolean; storeAs?: PeerPayload } = {}): Promise<PeerMessage> {
    if (c.revokedAt && !opts.allowRevoked) throw new PrincipiaError('revoked', 'this contact is revoked')
    const id = this.storeMessage(c.id, 'out', opts.storeAs ?? payload, 'failed', opts.agentId ?? null, now)
    try {
      await this.d.mailbox.put(c.identity, sealEnvelope(this.d.identity, c.identity, payload, new Date(now)))
      this.setStatus(id, 'sent', now)
      this.db.prepare('UPDATE people_contacts SET last_message_at = ? WHERE id = ?').run(iso(now), c.id)
    } catch {
      // stays failed; retried by poll()
    }
    return this.mustMessage(id)
  }

  private async resendFailed(now: number): Promise<void> {
    const rows = this.db.prepare("SELECT * FROM people_messages WHERE direction = 'out' AND status = 'failed' ORDER BY id LIMIT 50").all()
    for (const r of rows) {
      const m = messageFromRow(r as Record<string, unknown>)
      // invite_accept and share carry secrets that are not stored: those are not resent
      if (m.payload.kind === 'invite_accept' || m.payload.kind === 'share') continue
      const c = this.contactById(m.contactId)
      if (!c || (c.revokedAt && m.payload.kind !== 'revoke')) continue
      try {
        await this.d.mailbox.put(c.identity, sealEnvelope(this.d.identity, c.identity, m.payload, new Date(now)))
        this.setStatus(m.id, 'sent', now)
      } catch {
        return // relay still down; try again next poll
      }
    }
  }

  // ---- incoming ------------------------------------------------------------------------------------------------------

  /** Read the mailbox, handle each envelope, ack, resend failed outgoing messages. */
  async poll(): Promise<{ handled: number; dropped: number }> {
    let handled = 0
    let dropped = 0
    const cursorRow = this.db.prepare("SELECT value FROM people_kv WHERE key = 'mailbox_after'").get() as { value: string } | undefined
    let after: number | null = cursorRow ? Number(cursorRow.value) : null
    for (let page = 0; page < POLL_MAX_PAGES; page++) {
      const batch = await this.d.mailbox.fetch(after)
      if (batch.envelopes.length === 0) break
      const seqs: number[] = []
      let failure: unknown = null
      for (const { seq, envelope } of batch.envelopes.toSorted((x, y) => x.seq - y.seq)) {
        try {
          ;(await this.handleEnvelope(envelope)) ? handled++ : dropped++
        } catch (e) {
          failure = e // stop here: this one and everything after it stay in the mailbox for the next poll
          break
        }
        seqs.push(seq)
        after = Math.max(after ?? 0, seq)
      }
      for (let i = 0; i < seqs.length; i += 1000) await this.d.mailbox.ack(seqs.slice(i, i + 1000))
      if (after !== null) {
        this.db.prepare("INSERT INTO people_kv (key, value) VALUES ('mailbox_after', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(after))
      }
      if (failure) throw failure
      if (batch.next === null) break
    }
    const now = this.now()
    this.db.prepare('DELETE FROM people_seen_envelopes WHERE at < ?').run(iso(now - SEEN_RETENTION_MS))
    this.rate.prune(now - 2 * HOUR)
    await this.resendFailed(now)
    return { handled, dropped }
  }

  /**
   * Handle one raw envelope from the mailbox. Returns true when it was acted on, false when dropped (bad signature,
   * not for us, replay, unknown or revoked sender, refused by policy). Never throws for bad peer input; throws only
   * when a port fails, and then the envelope is not marked seen (poll() leaves it in the mailbox).
   */
  async handleEnvelope(raw: unknown): Promise<boolean> {
    const now = this.now()
    let env: PeerEnvelope
    let payload: PeerPayload
    try {
      ;({ envelope: env, payload } = openEnvelope(raw, this.d.identity, now))
    } catch (e) {
      const reason = e instanceof EnvelopeError ? e.reason : 'shape'
      this.d.audit({ actor: { kind: 'system' }, cmd: 'peer.in', args: { reason }, outcome: 'refused', errorCode: 'bad_signature', approvalId: null })
      return false
    }
    const seenKey = `${env.from}:${env.id}`
    const fresh = this.db.prepare('INSERT INTO people_seen_envelopes (id, at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING').run(seenKey, iso(now)) as { changes?: number | bigint }
    if (Number(fresh.changes ?? 0) !== 1) return false
    try {
      return await this.dispatch(env, payload, now)
    } catch (e) {
      // a port (approvals, inbox, agents) failed: forget the envelope so the next poll retries it
      this.db.prepare('DELETE FROM people_seen_envelopes WHERE id = ?').run(seenKey)
      throw e
    }
  }

  private async dispatch(env: PeerEnvelope, payload: PeerPayload, now: number): Promise<boolean> {
    if (payload.kind === 'invite_accept') return (await this.redeemInvite(env, payload, now)) !== null

    const c = this.contactBySignKey(env.from)
    if (!c || c.revokedAt) {
      this.d.audit({ actor: c ? { kind: 'peer', contactId: c.id } : { kind: 'system' }, cmd: `peer.in.${payload.kind}`, args: { from: env.from }, outcome: 'refused', errorCode: c ? 'revoked' : 'forbidden', approvalId: null })
      return false
    }
    this.db.prepare('UPDATE people_contacts SET last_message_at = ? WHERE id = ?').run(iso(now), c.id)
    switch (payload.kind) {
      case 'request':
        return this.onRequest(c, payload, now)
      case 'reply':
        return this.onReply(c, payload, now)
      case 'share':
        this.storeMessage(c.id, 'in', payload, 'delivered', null, now)
        await this.d.inbox.add({
          kind: 'info',
          title: clip(`${c.name} shared a chat with you (${payload.mode === 'watch' ? 'Watch' : 'Work here'})`, 200),
          body: `Untrusted link from ${c.name}:\n${payload.url}\nAgent: ${payload.agentName}`,
          contactId: c.id,
          approvalId: null,
          agentId: null,
        })
        return true
      case 'revoke':
        this.storeMessage(c.id, 'in', payload, 'delivered', null, now)
        await this.endContact(c, 'peer', now)
        await this.d.inbox.add({ kind: 'info', title: clip(`${c.name} removed you as a contact`, 200), body: 'Nothing more is exchanged with this contact.', contactId: c.id, approvalId: null, agentId: null })
        return true
    }
  }

  private async onRequest(c: Contact, p: Extract<PeerPayload, { kind: 'request' }>, now: number): Promise<boolean> {
    const audit = (outcome: 'ok' | 'refused' | 'pending_approval', why: string | null, approvalId: string | null = null) =>
      this.d.audit({ actor: { kind: 'peer', contactId: c.id }, cmd: 'peer.in.request', args: { toAgent: clip(p.toAgent, 80), bytes: p.text.length, why }, outcome, errorCode: outcome === 'refused' ? 'forbidden' : null, approvalId })
    if (p.requestId.length === 0 || p.requestId.length > MAX_REQUEST_ID) return (audit('refused', 'bad request id'), false)
    const dup = this.db.prepare("SELECT 1 FROM people_messages WHERE contact_id = ? AND direction = 'in' AND request_id = ?").get(c.id, p.requestId)
    if (dup) return false
    if (!this.rate.take(`in:${c.id}`, c.policy.maxRequestsPerHour, HOUR, now)) return (audit('refused', 'rate limited'), false)
    if (!c.policy.agents.includes(p.toAgent)) {
      const id = this.storeMessage(c.id, 'in', p, 'denied', null, now)
      audit('refused', 'agent not allowed by contact policy')
      await this.send(c, { kind: 'reply', requestId: p.requestId, status: 'denied', text: 'That agent does not take requests from you.' }, now)
      return Boolean(id)
    }
    // the approval shows the WHOLE text: the owner decides on exactly what would run. Created first, so a port
    // failure leaves nothing stored and the envelope is retried on the next poll.
    const { approvalId } = await this.d.approvals.createPeerRequest({
      contactId: c.id,
      title: clip(`Untrusted request from ${c.name} to ${p.toAgent}`, 200),
      detail: p.text,
      expiresAt: iso(now + PEER_REQUEST_APPROVAL_TTL_MS),
    })
    const id = this.storeMessage(c.id, 'in', p, 'pending', null, now)
    this.db.prepare('UPDATE people_messages SET approval_id = ? WHERE id = ?').run(approvalId, id)
    await this.d.inbox.add({
      kind: 'peer_request',
      title: clip(`${c.name} asks ${p.toAgent} (untrusted, needs your approval)`, 200),
      body: p.text,
      contactId: c.id,
      approvalId,
      agentId: null,
    })
    audit('pending_approval', null, approvalId)
    return true
  }

  private async onReply(c: Contact, p: Extract<PeerPayload, { kind: 'reply' }>, now: number): Promise<boolean> {
    const row = this.db
      .prepare("SELECT * FROM people_messages WHERE contact_id = ? AND direction = 'out' AND request_id = ? AND json_extract(payload, '$.kind') = 'request' AND status IN ('sent', 'delivered')")
      .get(c.id, p.requestId) as Record<string, unknown> | undefined
    if (!row) return false
    const out = messageFromRow(row)
    if (out.payload.kind !== 'request') return false
    this.setStatus(out.id, 'answered', now)
    this.storeMessage(c.id, 'in', p, 'answered', out.agentId, now)
    await this.d.inbox.add({
      kind: 'peer_reply',
      title: clip(`Reply from ${c.name}'s ${out.payload.toAgent} (${p.status}, untrusted)`, 200),
      body: p.text,
      contactId: c.id,
      approvalId: null,
      agentId: out.agentId,
    })
    this.d.audit({ actor: { kind: 'peer', contactId: c.id }, cmd: 'peer.in.reply', args: { status: p.status, bytes: p.text.length }, outcome: 'ok', errorCode: null, approvalId: null })
    return true
  }

  // ---- approval and sandboxed run -------------------------------------------------------------------------------------

  /** Call when a peer_request approval is decided, expires or is canceled. Safe to call twice. */
  async onApprovalDecided(approvalId: string, decision: 'approve' | 'deny' | 'expired' | 'canceled'): Promise<PeerMessage | null> {
    const row = this.db.prepare("SELECT * FROM people_messages WHERE approval_id = ? AND direction = 'in'").get(approvalId) as Record<string, unknown> | undefined
    if (!row) return null
    const m = messageFromRow(row)
    if (m.status !== 'pending' || m.payload.kind !== 'request') return m
    const c = this.mustContact(m.contactId)
    const now = this.now()
    const p = m.payload
    const reply = async (status: 'denied' | 'failed' | 'expired', text: string) => {
      if (!c.revokedAt) await this.send(c, { kind: 'reply', requestId: p.requestId, status, text }, now)
    }
    if (decision !== 'approve' || c.revokedAt) {
      this.setStatus(m.id, 'denied', now)
      if (decision === 'expired') await reply('expired', 'Nobody approved the request in time.')
      else if (decision === 'deny') await reply('denied', 'The owner declined the request.')
      return this.mustMessage(m.id)
    }
    this.setStatus(m.id, 'approved', now)
    const fail = async (ownerWhy: string) => {
      this.setStatus(m.id, 'failed', now)
      await reply('failed', 'The request was approved but could not be run in a sandbox right now.')
      await this.d.inbox.add({ kind: 'failed', title: clip(`Could not run ${c.name}'s request`, 200), body: ownerWhy, contactId: c.id, approvalId, agentId: null })
      return this.mustMessage(m.id)
    }
    let wt: { projectId: string; path: string }
    try {
      wt = await this.d.agents.prepareSharedWorktree({ contactId: c.id, contactName: c.name, toAgent: p.toAgent, sharedPaths: c.policy.sharedPaths ?? [] })
    } catch (e) {
      return fail(`No shared worktree: ${(e as Error).message}`)
    }
    const plan = this.d.planSandbox ?? planSandbox
    const probe = plan(this.d.sandbox, wt.path, {})
    if (!probe.ok) return fail(`Sandbox unavailable: ${probe.reason}. Peer requests never run outside the sandbox.`)
    try {
      const { agentId } = await this.d.agents.launchSandboxed({
        projectId: wt.projectId,
        worktreePath: wt.path,
        name: clip(`peer ${c.name} ${p.toAgent}`, 80),
        origin: { kind: 'peer', contactId: c.id, peerMessageId: m.id },
        prompt: sandboxPrompt({ contactName: c.name, toAgent: p.toAgent, text: p.text, fence: randomToken(12) }),
        spawn: (agentEnv) => {
          // filtered here too, whatever plan is in use: project env and owner tokens never reach the sandbox
          const r = plan(this.d.sandbox, wt.path, sandboxEnv(agentEnv, this.d.sandbox.modelEnvKeys))
          if (!r.ok) throw new PrincipiaError('sandbox_violation', r.reason)
          return r.spawn
        },
      })
      this.db.prepare("UPDATE people_messages SET status = 'running', agent_id = ?, updated_at = ? WHERE id = ?").run(agentId, iso(now), m.id)
    } catch (e) {
      return fail(`Launch failed: ${(e as Error).message}`)
    }
    this.d.audit({ actor: { kind: 'peer', contactId: c.id }, cmd: 'peer.in.request.run', args: { peerMessageId: m.id }, outcome: 'ok', errorCode: null, approvalId })
    return this.mustMessage(m.id)
  }

  /** Call when a sandboxed agent launched for a request reports or exits: its answer goes back to the coworker. */
  async onSandboxedAgentEnded(agentId: string, result: { status: 'done' | 'failed'; text: string }): Promise<PeerMessage | null> {
    const row = this.db.prepare("SELECT * FROM people_messages WHERE agent_id = ? AND direction = 'in' AND status = 'running'").get(agentId) as Record<string, unknown> | undefined
    if (!row) return null
    const m = messageFromRow(row)
    if (m.payload.kind !== 'request') return null
    const now = this.now()
    const c = this.mustContact(m.contactId)
    this.setStatus(m.id, 'answered', now)
    if (!c.revokedAt) {
      const text = result.text.length > 100_000 ? result.text.slice(0, 99_999) + '…' : result.text
      await this.send(c, { kind: 'reply', requestId: m.payload.requestId, status: result.status, text }, now)
    }
    return this.mustMessage(m.id)
  }

  // ---- shares --------------------------------------------------------------------------------------------------------

  async shareCreate(args: ArgsOf<'share.create'>): Promise<ResultOf<'share.create'>> {
    const relayUrl = this.d.identity.relayUrl
    if (!relayUrl && !this.d.shareBase) throw new PrincipiaError('unavailable', 'no share link base configured')
    const agentName = await this.d.agents.agentName(args.agentId)
    if (agentName === null) throw new PrincipiaError('not_found', 'no such agent')
    const now = this.now()
    const c = args.contactId ? this.mustContact(args.contactId) : null
    if (c?.revokedAt) throw new PrincipiaError('revoked', 'this contact is revoked')
    if (c && !c.policy.allowShares) throw new PrincipiaError('forbidden', 'this contact may not receive shares (policy.allowShares)')
    const id = newId('share', now)
    const token = randomToken(32)
    // through the relay (the server has no public address): every secret in the fragment, which never leaves the
    // browser; the guest's tunnel key is derived from the token (protocol GUEST_KEY_SALT)
    // a configured shareBase (principiad reachable at that address) wins; otherwise the relay
    let url: string
    let guest: { id: string; box: string } | null = null
    if (!this.d.shareBase && relayUrl) {
      const serverId = this.d.identity.serverId
      const guestId = newId('device', now)
      guest = { id: guestId, box: guestBoxPublicKey({ serverId, guestId, token }) }
      const frag = new URLSearchParams({ t: token, s: serverId, g: guestId, k: this.d.identity.box.publicKey })
      url = `${relayUrl.replace(/\/+$/, '')}${GUEST_LINK_PATH}#${frag.toString()}`
    } else {
      url = `${this.d.shareBase!.replace(/\/$/, '')}/s/${id}#${token}`
    }
    const expiresAt = iso(now + args.expiresInH * HOUR)
    this.db
      .prepare('INSERT INTO people_shares (id, agent_id, mode, contact_id, token_hash, created_at, expires_at, guest_id, guest_box) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, args.agentId, args.mode, c?.id ?? null, hashSecret('share', token), iso(now), expiresAt, guest?.id ?? null, guest?.box ?? null)
    if (c) {
      const payload: PeerPayload = { kind: 'share', shareId: id, mode: args.mode, agentName, url }
      const sent = await this.send(c, payload, now, { storeAs: { ...payload, url: '[redacted]' } })
      if (sent.status === 'failed') {
        this.db.prepare('DELETE FROM people_shares WHERE id = ?').run(id)
        throw new PrincipiaError('unavailable', "could not reach the coworker's relay; the share was not created")
      }
    }
    const row = this.db.prepare('SELECT * FROM people_shares WHERE id = ?').get(id) as Record<string, unknown>
    // the guest link (with its token) is shown once, here; contacts get theirs inside the encrypted message
    return shareFromRow(row, c ? null : url)
  }

  async shareList(args: ArgsOf<'share.list'>): Promise<ResultOf<'share.list'>> {
    const where: string[] = []
    const params: unknown[] = []
    if (args.agentId) (where.push('agent_id = ?'), params.push(args.agentId))
    if (!args.includeRevoked) where.push('revoked_at IS NULL')
    const rows = this.db.prepare(`SELECT * FROM people_shares ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`).all(...params)
    return { items: rows.map((r) => shareFromRow(r as Record<string, unknown>)) }
  }

  async shareRevoke(args: ArgsOf<'share.revoke'>): Promise<ResultOf<'share.revoke'>> {
    const row = this.db.prepare('SELECT * FROM people_shares WHERE id = ?').get(args.shareId) as Record<string, unknown> | undefined
    if (!row) throw new PrincipiaError('not_found', 'no such share')
    if (!row.revoked_at) this.db.prepare('UPDATE people_shares SET revoked_at = ? WHERE id = ?').run(iso(this.now()), args.shareId)
    return shareFromRow(this.db.prepare('SELECT * FROM people_shares WHERE id = ?').get(args.shareId) as Record<string, unknown>)
  }

  /**
   * Check a share token (from a guest link or a contact's Watch/Work-here link). `need: 'work'` (sending messages)
   * requires a work share. Throws unauthorized / revoked / forbidden. The caller then limits the guest to `agentId`.
   */
  authorizeShare(token: string, need: 'watch' | 'work'): { share: Share; actor: Extract<Actor, { kind: 'guest' }> } {
    const row = this.db.prepare('SELECT * FROM people_shares WHERE token_hash = ?').get(hashSecret('share', token)) as Record<string, unknown> | undefined
    const share = this.liveShare(row)
    if (need === 'work' && share.mode !== 'work') throw new PrincipiaError('forbidden', 'this is a Watch (read-only) share')
    return { share, actor: { kind: 'guest', shareId: share.id } }
  }

  /**
   * A guest through the relay, by its share's routing id (protocol GUEST_KEY_SALT): the share and the guest's static
   * box public key. Throws unauthorized / revoked exactly like authorizeShare.
   */
  authorizeGuestRelay(guestId: string): { share: Share; boxPublicKey: string } {
    const row = this.db.prepare('SELECT * FROM people_shares WHERE guest_id = ?').get(guestId) as Record<string, unknown> | undefined
    const share = this.liveShare(row)
    return { share, boxPublicKey: row!.guest_box as string }
  }

  /** Guests the relay may let through: the routing id and box key of every live share made with a relay link. */
  guestRelayList(): Array<{ guestId: string; boxPublicKey: string }> {
    const rows = this.db
      .prepare(
        `SELECT s.guest_id, s.guest_box FROM people_shares s LEFT JOIN people_contacts c ON c.id = s.contact_id
         WHERE s.guest_id IS NOT NULL AND s.guest_box IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at > ? AND c.revoked_at IS NULL
         ORDER BY s.id`,
      )
      .all(iso(this.now())) as { guest_id: string; guest_box: string }[]
    return rows.map((r) => ({ guestId: r.guest_id, boxPublicKey: r.guest_box }))
  }

  private liveShare(row: Record<string, unknown> | undefined): Share {
    if (!row) throw new PrincipiaError('unauthorized', 'unknown share link')
    const share = shareFromRow(row)
    if (share.revokedAt) throw new PrincipiaError('revoked', 'this share was revoked')
    if (Date.parse(share.expiresAt) <= this.now()) throw new PrincipiaError('unauthorized', 'this share link expired')
    if (share.contactId && this.contactById(share.contactId)?.revokedAt) throw new PrincipiaError('revoked', 'this contact was revoked')
    return share
  }

  // ---- rows ----------------------------------------------------------------------------------------------------------

  private insertContact(id: string, name: string, identity: ServerIdentity, now: number): void {
    this.db
      .prepare('INSERT INTO people_contacts (id, name, server_id, identity_name, sign_key, box_key, relay_url, policy, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, name, identity.serverId, cleanName(identity.name), identity.signPublicKey, identity.boxPublicKey, identity.relayUrl, JSON.stringify(DEFAULT_POLICY), iso(now))
  }

  private contactById(id: string): Contact | null {
    const r = this.db.prepare('SELECT * FROM people_contacts WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return r ? contactFromRow(r) : null
  }
  private contactBySignKey(key: string): Contact | null {
    const r = this.db.prepare('SELECT * FROM people_contacts WHERE sign_key = ?').get(key) as Record<string, unknown> | undefined
    return r ? contactFromRow(r) : null
  }
  private mustContact(id: string): Contact {
    const c = this.contactById(id)
    if (!c) throw new PrincipiaError('not_found', 'no such contact')
    return c
  }

  private storeMessage(contactId: string, direction: 'in' | 'out', payload: PeerPayload, status: PeerMessage['status'], agentId: string | null, now: number): string {
    const id = newId('peerMessage', now)
    const requestId = payload.kind === 'request' || payload.kind === 'reply' ? payload.requestId : null
    this.db
      .prepare('INSERT INTO people_messages (id, contact_id, direction, request_id, payload, status, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, contactId, direction, requestId, JSON.stringify(payload), status, agentId, iso(now), iso(now))
    return id
  }
  private setStatus(id: string, status: PeerMessage['status'], now: number): void {
    this.db.prepare('UPDATE people_messages SET status = ?, updated_at = ? WHERE id = ?').run(status, iso(now), id)
  }
  private mustMessage(id: string): PeerMessage {
    return messageFromRow(this.db.prepare('SELECT * FROM people_messages WHERE id = ?').get(id) as Record<string, unknown>)
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>
}

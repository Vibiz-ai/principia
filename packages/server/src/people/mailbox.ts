/**
 * The relay mailbox client (relay.ts RELAY_PATHS.mailbox / mailboxAck). Envelopes go to the RECIPIENT's relay
 * (identity.relayUrl); we read our own mailbox from our relay. Every request is signed (relay auth headers) with our
 * Ed25519 key over `principia-relay-v1\n<METHOD>\n<path+query>\n<at>\n<sha256(body)>`.
 */
import { RELAY_AUTH_HEADERS, RELAY_PATHS, type PeerEnvelope, type ServerIdentity } from '@principia/protocol'
import { relayAuth, type Identity } from './crypto.ts'

export interface MailboxBatch {
  /** envelopes as received: each is validated (shape, signature, recipient) by openEnvelope, never trusted here */
  envelopes: { seq: number; envelope: unknown }[]
  next: number | null
}

export interface Mailbox {
  put(to: ServerIdentity, envelope: PeerEnvelope): Promise<void>
  fetch(after: number | null): Promise<MailboxBatch>
  ack(seqs: number[]): Promise<void>
}

export class MailboxError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'MailboxError'
    this.status = status
  }
}

/** a relay call gives up after this long (a hung relay must not hold anything up) */
const RELAY_TIMEOUT_MS = 20_000

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  text(): Promise<string>
}>

export class RelayMailbox implements Mailbox {
  private readonly me: Identity
  private readonly fetchImpl: FetchLike
  constructor(me: Identity, fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike) {
    if (!me.relayUrl) throw new Error('RelayMailbox needs this server identity to have a relayUrl')
    this.me = me
    this.fetchImpl = fetchImpl
  }

  private async call(base: string, method: string, path: string, body: unknown): Promise<unknown> {
    const text = body === undefined ? '' : JSON.stringify(body)
    const auth = relayAuth(this.me.sign, method, path, text)
    const headers: Record<string, string> = {
      [RELAY_AUTH_HEADERS.key]: auth.key,
      [RELAY_AUTH_HEADERS.at]: auth.at,
      [RELAY_AUTH_HEADERS.sig]: auth.sig,
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await this.fetchImpl(new URL(path, base).toString(), { method, headers, signal: AbortSignal.timeout(RELAY_TIMEOUT_MS), ...(body !== undefined ? { body: text } : {}) })
    const out = await res.text()
    if (!res.ok) throw new MailboxError(res.status, `relay ${method} ${path.split('?')[0]} failed: HTTP ${res.status}`)
    return out ? JSON.parse(out) : null
  }

  async put(to: ServerIdentity, envelope: PeerEnvelope): Promise<void> {
    const base = to.relayUrl ?? this.me.relayUrl!
    await this.call(base, 'PUT', RELAY_PATHS.mailbox.replace(':recipient', to.signPublicKey), envelope)
  }

  async fetch(after: number | null): Promise<MailboxBatch> {
    const path = RELAY_PATHS.mailbox.replace(':recipient', this.me.sign.publicKey) + (after === null ? '' : `?after=${after}`)
    const raw = (await this.call(this.me.relayUrl!, 'GET', path, undefined)) as { envelopes?: unknown; next?: unknown } | null
    const list = Array.isArray(raw?.envelopes) ? raw.envelopes : []
    const envelopes = list
      .filter((e): e is { seq: number; envelope: unknown } => typeof e === 'object' && e !== null && Number.isInteger((e as { seq?: unknown }).seq))
      .map((e) => ({ seq: e.seq, envelope: e.envelope }))
    return { envelopes, next: Number.isInteger(raw?.next) ? (raw!.next as number) : null }
  }

  async ack(seqs: number[]): Promise<void> {
    if (seqs.length === 0) return
    await this.call(this.me.relayUrl!, 'POST', RELAY_PATHS.mailboxAck.replace(':recipient', this.me.sign.publicKey), { seqs })
  }
}

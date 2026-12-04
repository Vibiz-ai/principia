/**
 * CLI-FIRST.md §12.4: the founder pairs their own terminal. `principia login`, outside every Principia session, reaches
 * the socket with no token and asks to pair; Principia shows a card on the Mac with a 4-digit code the terminal prints
 * too. Approve (on the Mac, or from a terminal already paired: `app cli-devices approve <id> --code`) mints a founder
 * token (caller founder/cli, 30 days from its last use) that only the asking terminal can collect (it holds the
 * request's secret, and the kernel must say the same process asks). Deny, or nobody answering in 2 minutes, mints
 * nothing.
 *
 * A request from a process inside any Principia session (or one that left a session) is refused before any card shows:
 * an agent can never pair itself, whoever clicks. When Principia cannot tell which process asks (the peer check is not
 * built, or there is no reaper to say whose process it is), every request is refused: pairing is closed, never open.
 * The label is what the asking terminal says about itself; the card says so. Every decision (approved, denied,
 * expired) and every refusal is an audit row (command `login`).
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { HiveError } from '../../shared/errors'
import type { Tokens } from './tokens'
import type { CallMeta, CallResult } from '../../shared/commands/types'
import { FOUNDER_CLI, FOUNDER_UI } from '../../shared/commands/types'
import type { Audit } from './audit'
import { COMMAND_SCHEMA_STRING } from '../../shared/commands/version'

export const PAIR_TTL_MS = 120_000
/** pending requests at once (each has its own card) */
export const PAIR_MAX_PENDING = 3
/** requests per 10 minutes (a loop asking again and again never floods the founder's screen) */
export const PAIR_MAX_PER_WINDOW = 10
const WINDOW_MS = 10 * 60_000

export type PairStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'collected'
export interface PairView {
  id: string
  code: string
  label: string
  createdAt: string
  expiresAt: string
  status: PairStatus
  decidedVia: string | null
  /** the paired terminal's token id (tok_…) once approved */
  tokenId: string | null
}
export interface PairAudit {
  outcome: 'approved' | 'denied' | 'expired' | 'refused'
  pairingId: string | null
  label: string
  /** mac, cli, timeout (or null for a refusal) */
  decidedVia: string | null
  tokenId: string | null
  reason?: string
}
interface PairReq extends PairView {
  secretHash: string
  peerPid: number | null | undefined
  token: string | null
}

export interface PairingDeps {
  tokens: Tokens
  /**
   * Why this process may not pair (it is in, or left, a Principia session, or the check cannot run), or null. Absent,
   * or the peer is unknown (`undefined`: the peer check is unavailable in this build): every request is refused.
   */
  refuse?(peerPid: number): Promise<string | null>
  /** an audit row for each decision and refusal (founder/ui from the Mac card, founder/cli from a paired terminal) */
  audit?(e: PairAudit): void
  /** shows the card on the Mac; resolves with the founder's answer (null: closed or timed out). Absent: no Mac card. */
  confirm?(r: PairView, signal: AbortSignal): Promise<'approve' | 'deny' | null>
  now?(): number
  ttlMs?: number
  log?: { info?(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
function eqHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}
const cleanLabel = (v: unknown): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : ''
  return s || 'A terminal'
}
const view = (r: PairReq): PairView => ({ id: r.id, code: r.code, label: r.label, createdAt: r.createdAt, expiresAt: r.expiresAt, status: r.status, decidedVia: r.decidedVia, tokenId: r.tokenId })

export class Pairing extends EventEmitter {
  private reqs = new Map<string, PairReq>()
  private recent: number[] = []
  private aborts = new Map<string, AbortController>()
  private readonly now: () => number
  private readonly ttl: number

  constructor(private readonly d: PairingDeps) {
    super()
    this.setMaxListeners(50)
    this.now = d.now ?? Date.now
    this.ttl = d.ttlMs ?? PAIR_TTL_MS
  }

  /** `principia login`: a new request. Returns the code to show and the secret only this terminal keeps. */
  async start(args: { label?: unknown }, peerPid: number | null | undefined): Promise<{ pairingId: string; code: string; secret: string; expiresAt: string }> {
    this.sweep()
    const label = cleanLabel(args.label)
    const refused = (why: string, message: string): HiveError => {
      this.d.log?.warn('commands: pairing refused', { peerPid, why })
      this.audit({ outcome: 'refused', pairingId: null, label, decidedVia: null, tokenId: null, reason: why })
      return new HiveError('peer_refused', message)
    }
    if (peerPid === null) throw refused('unknown peer', 'Could not tell which process is asking to pair')
    // closed, never open: without the peer check an agent could ask (and be approved) as the founder
    if (peerPid === undefined || !this.d.refuse) {
      throw refused('peer check unavailable', 'This Principia cannot tell which process asks to pair (its peer check is not available), so no terminal can pair as the founder. Update or reinstall Principia.')
    }
    const why = await this.d.refuse(peerPid)
    if (why) throw refused(why, `A terminal inside Principia cannot pair as the founder (${why}). Run principia login from your own terminal.`)
    const t = this.now()
    this.recent = this.recent.filter((x) => t - x < WINDOW_MS)
    const pending = [...this.reqs.values()].filter((r) => r.status === 'pending')
    if (pending.length >= PAIR_MAX_PENDING || this.recent.length >= PAIR_MAX_PER_WINDOW) throw new HiveError('rate_limited', 'Too many pairing requests; wait a few minutes and try again')
    this.recent.push(t)
    const secret = randomBytes(32).toString('base64url')
    const r: PairReq = {
      id: `pair_${randomBytes(8).toString('hex')}`,
      code: String(randomInt(0, 10_000)).padStart(4, '0'),
      label,
      createdAt: new Date(t).toISOString(),
      expiresAt: new Date(t + this.ttl).toISOString(),
      status: 'pending',
      decidedVia: null,
      tokenId: null,
      secretHash: sha(secret),
      peerPid,
      token: null
    }
    this.reqs.set(r.id, r)
    this.d.log?.info?.('commands: a terminal asks to pair', { id: r.id, label: r.label, code: r.code })
    this.emit('changed', view(r))
    if (this.d.confirm) {
      const ac = new AbortController()
      this.aborts.set(r.id, ac)
      void this.d
        .confirm(view(r), ac.signal)
        .then((answer) => {
          if (answer === 'approve') this.approve(r.id, r.code, 'mac')
          else if (answer === 'deny') this.deny(r.id, 'mac')
        })
        .catch((e: unknown) => this.d.log?.warn('commands: pairing card failed', { e: String(e) }))
        .finally(() => this.aborts.delete(r.id))
    }
    return { pairingId: r.id, code: r.code, secret, expiresAt: r.expiresAt }
  }

  pending(): PairView[] {
    this.sweep()
    return [...this.reqs.values()].filter((r) => r.status === 'pending').map(view)
  }
  get(id: string): PairView | null {
    const r = this.reqs.get(id)
    return r ? view(r) : null
  }

  /** The founder said yes (the Mac card, or a paired terminal with the same code): a founder token for that terminal. */
  approve(id: string, code: unknown, via: string): PairView {
    this.sweep()
    const r = this.reqs.get(id)
    if (!r) throw new HiveError('not_found', 'No such pairing request (it may have expired)')
    if (r.status !== 'pending') throw new HiveError('conflict', `This pairing request is already ${r.status}`)
    if (typeof code !== 'string' || code.trim() !== r.code) throw new HiveError('bad_request', 'The code does not match the one that terminal shows')
    const t = this.d.tokens.mintDevice(r.label)
    r.status = 'approved'
    r.decidedVia = via
    r.token = t.token
    r.tokenId = t.id
    this.finish(r)
    return view(r)
  }

  deny(id: string, via: string): PairView {
    this.sweep()
    const r = this.reqs.get(id)
    if (!r) throw new HiveError('not_found', 'No such pairing request (it may have expired)')
    if (r.status !== 'pending') throw new HiveError('conflict', `This pairing request is already ${r.status}`)
    r.status = 'denied'
    r.decidedVia = via
    this.finish(r)
    return view(r)
  }

  /**
   * The asking terminal waits for the answer and collects its token, once. Only with the request's secret, and (when
   * the kernel can tell) from the same process that asked.
   */
  async wait(args: { pairingId?: unknown; secret?: unknown }, peerPid: number | null | undefined, maxMs = this.ttl + 5000, signal?: AbortSignal): Promise<{ token: string; tokenId: string; label: string }> {
    const id = typeof args.pairingId === 'string' ? args.pairingId : ''
    const r = this.reqs.get(id)
    const secret = typeof args.secret === 'string' ? args.secret : ''
    if (!r || !secret || !eqHex(sha(secret), r.secretHash)) throw new HiveError('not_found', 'No such pairing request')
    if (typeof r.peerPid === 'number' && typeof peerPid === 'number' && r.peerPid !== peerPid) throw new HiveError('peer_refused', 'Only the terminal that asked can finish pairing')
    if (r.status === 'pending') {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          this.off(`decided:${r.id}`, done)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, Math.max(0, Math.min(maxMs, Date.parse(r.expiresAt) - this.now() + 50)))
        this.on(`decided:${r.id}`, done)
        signal?.addEventListener('abort', done)
      })
      this.sweep()
    }
    if (r.status === 'approved' && r.token) {
      const out = { token: r.token, tokenId: r.tokenId!, label: r.label }
      r.token = null
      r.status = 'collected'
      this.emit('changed', view(r))
      return out
    }
    if (r.status === 'denied') throw new HiveError('approval_denied', 'The founder said no; this terminal is not paired.')
    if (r.status === 'collected') throw new HiveError('conflict', 'This pairing was already collected')
    if (r.status === 'expired') throw new HiveError('approval_expired', 'Nobody answered in time; this terminal is not paired.')
    throw new HiveError('wait_timeout', 'Still waiting for the founder')
  }

  /** Requests past their time expire; an approved token nobody collected is revoked. Old rows go after 10 minutes. */
  sweep(): void {
    const t = this.now()
    for (const r of [...this.reqs.values()]) {
      const past = Date.parse(r.expiresAt) <= t
      if (r.status === 'pending' && past) {
        r.status = 'expired'
        r.decidedVia = 'timeout'
        this.finish(r)
      } else if (r.status === 'approved' && r.token && t - Date.parse(r.expiresAt) > 60_000) {
        if (r.tokenId) this.d.tokens.revoke(r.tokenId)
        r.token = null
        r.status = 'expired'
      }
      if (r.status !== 'pending' && t - Date.parse(r.expiresAt) > 10 * 60_000) this.reqs.delete(r.id)
    }
  }

  private audit(e: PairAudit): void {
    try {
      this.d.audit?.(e)
    } catch (err) {
      this.d.log?.warn('commands: pairing audit failed', { e: String(err) })
    }
  }

  private finish(r: PairReq): void {
    if (r.status === 'approved' || r.status === 'denied' || r.status === 'expired') {
      this.audit({ outcome: r.status, pairingId: r.id, label: r.label, decidedVia: r.decidedVia, tokenId: r.tokenId })
    }
    this.aborts.get(r.id)?.abort()
    this.aborts.delete(r.id)
    this.emit('changed', view(r))
    this.emit(`decided:${r.id}`)
  }
}

/** The socket's tokenless pairing commands: `login` (ask) and `login wait` (collect). */
export const isPairingCommand = (command: unknown): 'start' | 'wait' | null => {
  const c = Array.isArray(command) ? command.join(' ') : String(command ?? '')
  return c === 'login' ? 'start' : c === 'login wait' ? 'wait' : null
}

/**
 * The socket's answer to a tokenless `login` / `login wait` (CallResult shape, so every client reads it like any call).
 * `login wait` ends early when the terminal goes away.
 */
export async function pairOverSocket(
  pairing: Pairing,
  step: 'start' | 'wait',
  env: { args?: unknown },
  peerPid: number | null | undefined,
  stream?: { onClose(fn: () => void): void }
): Promise<CallResult> {
  const meta: CallMeta = { command: step === 'start' ? 'login' : 'login wait', requestId: null, caller: 'unpaired', schema: COMMAND_SCHEMA_STRING }
  const args = env.args && typeof env.args === 'object' && !Array.isArray(env.args) ? (env.args as Record<string, unknown>) : {}
  try {
    if (step === 'start') return { ok: true, result: await pairing.start({ label: args.label }, peerPid), meta }
    const ac = new AbortController()
    stream?.onClose(() => ac.abort())
    return { ok: true, result: await pairing.wait(args, peerPid, undefined, ac.signal), meta }
  } catch (e) {
    const err = HiveError.from(e)
    return { ok: false, error: { code: err.code, message: err.message }, meta }
  }
}

/**
 * The audit row of a pairing decision or refusal: command `login`, the founder's surface that decided (the Mac card is
 * founder/ui, `app cli-devices approve|deny` from a paired terminal founder/cli; a timeout or a refusal is the Mac's
 * own), the token it minted, the label the terminal gave (marked as its own words).
 */
export function recordPairing(audit: Pick<Audit, 'record'>, e: PairAudit): string {
  const outcome = e.outcome === 'approved' ? 'ok' : e.outcome === 'denied' ? 'denied' : e.outcome === 'expired' ? 'expired' : 'error'
  return audit.record({
    caller: e.decidedVia === 'cli' ? FOUNDER_CLI : FOUNDER_UI,
    companyId: null,
    command: 'login',
    channel: null,
    args: { pairingId: e.pairingId, labelFromTerminal: e.label, tokenId: e.tokenId, decidedVia: e.decidedVia, outcome: e.outcome, ...(e.reason ? { reason: e.reason } : {}) },
    requestId: null,
    outcome,
    errorCode: e.outcome === 'refused' ? 'peer_refused' : null,
    durationMs: 0
  })
}

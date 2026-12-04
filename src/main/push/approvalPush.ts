/**
 * CLI-FIRST.md §5 / §13.4: approval cards reach the founder's iPhone by push. When an agent's irreversible command
 * waits for the founder, every paired phone with notifications on gets one push through the founder's cloud (the
 * relay that holds the APNs key): a title with no work content ("Approval needed: a delete") and the card's ask id.
 * The phone opens the card from the Mac (or answers it from the notification: Approve / Deny).
 *
 * Timeout policy (the card's own expiry, 30 min by default, 1 min to 24 h):
 * - when the card opens: one push;
 * - at 80 % of its time, if it is still open and had 10 minutes or more: one reminder ("… 6 min left");
 * - when it is decided or expires: one last push with the same collapse id, which replaces the earlier one on the phone
 *   ("Expired: nobody answered, nothing was done"; "Approved on your Mac"), so a stale card never sits there to tap.
 * Nothing is sent when the cloud is not linked, when it is asleep (a push never wakes it), or when no phone has
 * notifications on. A push that fails is logged; the card in Needs you is the source of truth.
 */
import type { ApprovalKind } from '../../shared/commands/types'
import type { PushSendRequest, PushSendResponse } from '../../shared/cloud'
import type { DB } from '../db'
import { FULL_CONTENT_KINDS } from '../commands/approvals'

export interface PushTarget {
  deviceId: string
  token: string
  environment: 'sandbox' | 'production'
}

/** The relay (the founder's cloud): null when there is none to send through now. */
export interface PushRelay {
  send(p: PushSendRequest): Promise<PushSendResponse>
}

/** The approval as the Approvals emitter tells it (ApprovalView's fields this needs). */
export interface ApprovalEvent {
  id: string
  kind: ApprovalKind
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'failed'
  askId: string | null
  createdAt: string
  expiresAt: string
  decidedVia?: string | null
}

/** "a delete", "money", "a customer email": what the title may say (never the business, the command or its args). */
export const KIND_WORDS: Record<ApprovalKind, string> = {
  money: 'spending money',
  customer_email: 'a customer email',
  public_post: 'a public post',
  delete: 'a delete',
  use_key: 'using a key',
  publish_code: 'publishing code',
  routine: 'a routine',
  terminal: 'a command from your terminal'
}
/**
 * §5: money, a customer email and a public post are approved on the card that shows all of it, so their push offers
 * no Approve (kind 'review': Deny, or a tap that opens Needs you). Every other kind may be approved from the push.
 */
export function pushKindOf(kind: ApprovalKind): 'approval' | 'review' {
  return FULL_CONTENT_KINDS.has(kind) ? 'review' : 'approval'
}
export const REMINDER_AT = 0.8
export const REMINDER_MIN_MS = 10 * 60_000

export function approvalTitle(kind: ApprovalKind): string {
  return `Approval needed: ${KIND_WORDS[kind] ?? 'an action'}`
}
export function reminderTitle(kind: ApprovalKind, leftMs: number): string {
  return `Still waiting: ${KIND_WORDS[kind] ?? 'an action'} (${Math.max(1, Math.round(leftMs / 60_000))} min left)`
}
export function outcomeTitle(e: Pick<ApprovalEvent, 'status' | 'decidedVia'>): string {
  const where = e.decidedVia === 'phone' ? 'on your phone' : e.decidedVia === 'cli' ? 'in your terminal' : 'on your Mac'
  switch (e.status) {
    case 'approved':
      return `Approved ${where}: done`
    case 'failed':
      return `Approved ${where}, but it failed`
    case 'denied':
      return `Denied ${where}: nothing was done`
    case 'expired':
      return 'Expired: nobody answered, nothing was done'
    default:
      return 'Approval needed'
  }
}

/** The paired phones that turned notifications on (phone_devices.push_token), never a revoked or expired one. */
export class PhonePushTokens {
  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now
  ) {}
  targets(): PushTarget[] {
    try {
      const rows = this.db
        .prepare("SELECT id, push_token AS token, push_env AS env FROM phone_devices WHERE revoked_at IS NULL AND push_token IS NOT NULL AND expires_at > ?")
        .all(new Date(this.now()).toISOString()) as { id: string; token: string; env: string | null }[]
      return rows.map((r) => ({ deviceId: r.id, token: r.token, environment: r.env === 'sandbox' ? 'sandbox' : 'production' }))
    } catch {
      return []
    }
  }
  /** The phone's APNs token (null turns push off for that phone). */
  set(deviceId: string, token: string | null, environment: 'sandbox' | 'production' = 'production'): boolean {
    return (
      this.db
        .prepare('UPDATE phone_devices SET push_token = ?, push_env = ?, push_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(token, token ? environment : null, new Date(this.now()).toISOString(), deviceId).changes > 0
    )
  }
  /** APNs said this token is gone (the app was removed): forget it. */
  forget(token: string): void {
    try {
      this.db.prepare('UPDATE phone_devices SET push_token = NULL, push_env = NULL WHERE push_token = ?').run(token)
    } catch {
      /* next time */
    }
  }
}

export interface ApprovalPushDeps {
  tokens: Pick<PhonePushTokens, 'targets' | 'forget'>
  relay(): PushRelay | null
  now?(): number
  setTimer?(fn: () => void, ms: number): { cancel(): void }
  log?: { info?(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }
}

export class ApprovalPush {
  private opened = new Set<string>()
  private reminders = new Map<string, { cancel(): void }>()
  private readonly now: () => number
  constructor(private readonly d: ApprovalPushDeps) {
    this.now = d.now ?? Date.now
  }

  /** Feed every Approvals 'changed' event here. Returns the pushes it started (tests await them). */
  onChanged(e: ApprovalEvent): Promise<void> {
    if (!e.askId) return Promise.resolve() // no card: nothing on the phone to open
    if (e.status === 'pending') {
      if (this.opened.has(e.id)) return Promise.resolve()
      this.opened.add(e.id)
      this.schedule(e)
      return this.sendAll({ title: approvalTitle(e.kind), askId: e.askId, collapseId: e.id, kind: pushKindOf(e.kind) })
    }
    // decided or expired: the reminder goes; the phone's card is replaced by the outcome (once)
    this.reminders.get(e.id)?.cancel()
    this.reminders.delete(e.id)
    if (!this.opened.delete(e.id)) return Promise.resolve()
    return this.sendAll({ title: outcomeTitle(e), askId: e.askId, collapseId: e.id, kind: 'outcome' })
  }

  stop(): void {
    for (const r of this.reminders.values()) r.cancel()
    this.reminders.clear()
  }

  private schedule(e: ApprovalEvent): void {
    const created = Date.parse(e.createdAt)
    const expires = Date.parse(e.expiresAt)
    const span = expires - created
    if (!(span >= REMINDER_MIN_MS)) return
    const at = created + span * REMINDER_AT
    const ms = Math.max(0, at - this.now())
    const set = this.d.setTimer ?? ((fn: () => void, t: number) => {
      const h = setTimeout(fn, t)
      h.unref?.()
      return { cancel: () => clearTimeout(h) }
    })
    this.reminders.set(
      e.id,
      set(() => {
        this.reminders.delete(e.id)
        if (!this.opened.has(e.id)) return
        void this.sendAll({ title: reminderTitle(e.kind, expires - this.now()), askId: e.askId!, collapseId: e.id, kind: pushKindOf(e.kind) })
      }, ms)
    )
  }

  private async sendAll(p: Omit<PushSendRequest, 'token' | 'environment'>): Promise<void> {
    const targets = this.d.tokens.targets()
    if (!targets.length) return
    let relay: PushRelay | null = null
    try {
      relay = this.d.relay()
    } catch {
      relay = null
    }
    if (!relay) return
    await Promise.all(
      targets.map(async (t) => {
        try {
          let r: PushSendResponse
          try {
            r = await relay!.send({ ...p, token: t.token, environment: t.environment })
          } catch (e) {
            // a cloud from before 'review' refuses the kind: a plain notification (no actions at all) still reaches
            // the phone, and still never offers Approve
            if (p.kind !== 'review') throw e
            r = await relay!.send({ ...p, kind: 'outcome', token: t.token, environment: t.environment })
          }
          if (r.unregistered) this.d.tokens.forget(t.token)
          if (!r.sent) this.d.log?.warn('push: not sent', { device: t.deviceId, reason: r.reason ?? null })
        } catch (e) {
          this.d.log?.warn('push: relay failed', { device: t.deviceId, e: e instanceof Error ? e.message : String(e) })
        }
      })
    )
  }
}

/**
 * Content-free pushes. The text is fixed; only a badge number goes with it. No titles, names, ids or routing data ever
 * leave for Apple (the phone opens the inbox, which is the truth). The phone registers its native APNs token, and the
 * relay sends straight to Apple (apns.ts). FCM (Android) is not wired: such tokens are refused at register.
 */
import type { PushRegister } from '@principia/protocol'

export const PUSH_TITLE = 'Principia'
export const PUSH_BODY = 'Something needs you'

export interface PushMessage {
  provider: PushRegister['provider']
  token: string
  badge?: number
}

export type PushOutcome = { ok: true } | { ok: false; unregistered: boolean; error: string }

export type PushSender = (msg: PushMessage) => Promise<PushOutcome>

/** The providers this relay can deliver to (register refuses the rest). */
export const SUPPORTED_PROVIDERS: ReadonlyArray<PushRegister['provider']> = ['apns']

/**
 * Picks the sender for the token's provider. A stored token of a provider we cannot deliver to (an old Expo token,
 * say) is reported unregistered, so the relay drops it and the phone registers again on its next launch.
 */
export function pushRouter(senders: { apns: PushSender }): PushSender {
  return async (msg) => {
    if (msg.provider === 'apns') return senders.apns(msg)
    return { ok: false, unregistered: true, error: `provider ${msg.provider} is not supported by this relay` }
  }
}

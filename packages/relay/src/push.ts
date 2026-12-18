/**
 * Content-free pushes through Expo's push service. The text is fixed; only a badge number goes with it. No titles,
 * names, ids or routing data ever leave for Apple/Google (the phone opens the inbox, which is the truth).
 */
export const PUSH_TITLE = 'Principia'
export const PUSH_BODY = 'Something needs you'
export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send'

export interface PushMessage {
  token: string
  badge?: number
}

export type PushOutcome = { ok: true } | { ok: false; unregistered: boolean; error: string }

export type PushSender = (msg: PushMessage) => Promise<PushOutcome>

/** The Expo push message body, exactly what leaves the relay. Exported so tests can pin it. */
export function expoMessage(msg: PushMessage): Record<string, unknown> {
  return {
    to: msg.token,
    title: PUSH_TITLE,
    body: PUSH_BODY,
    sound: 'default',
    priority: 'high',
    ...(msg.badge !== undefined ? { badge: msg.badge } : {}),
  }
}

export function expoPushSender(opts: { fetch?: typeof fetch; accessToken?: string } = {}): PushSender {
  const f = opts.fetch ?? fetch
  return async (msg) => {
    let res: Response
    try {
      res = await f(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(opts.accessToken ? { authorization: `Bearer ${opts.accessToken}` } : {}),
        },
        body: JSON.stringify(expoMessage(msg)),
      })
    } catch (e) {
      return { ok: false, unregistered: false, error: `expo unreachable: ${(e as Error).message}` }
    }
    const body = (await res.json().catch(() => null)) as { data?: { status?: string; message?: string; details?: { error?: string } } } | null
    const ticket = body?.data
    if (res.ok && ticket?.status === 'ok') return { ok: true }
    const err = ticket?.details?.error ?? ticket?.message ?? `expo http ${res.status}`
    return { ok: false, unregistered: err === 'DeviceNotRegistered', error: err }
  }
}

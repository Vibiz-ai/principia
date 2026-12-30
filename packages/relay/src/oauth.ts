/**
 * App sign-ins (protocol connectors.ts): the app sends the browser to /oauth/callback here, and the server that
 * started it collects the answer once, with a signed call. Held in memory for ten minutes. The code alone is
 * worthless: exchanging it takes the PKCE verifier (or, for Slack, the client secret), which stays on that server.
 */
import { OAUTH_STATE, type OAuthAnswer } from '@principia/protocol'

const TTL_MS = 10 * 60_000
const MAX_HELD = 2000

export class OAuthAnswers {
  private readonly held = new Map<string, { answer: OAuthAnswer; at: number }>()
  private readonly now: () => number
  constructor(now: () => number) {
    this.now = now
  }

  put(state: string, answer: OAuthAnswer): void {
    const t = this.now()
    for (const [k, v] of this.held) if (t - v.at > TTL_MS) this.held.delete(k)
    // the first answer stands: a replayed address does not replace it
    if (this.held.has(state)) return
    if (this.held.size >= MAX_HELD) this.held.delete(this.held.keys().next().value!)
    this.held.set(state, { answer, at: t })
  }

  /** null: nothing (yet). `forbidden`: another server's */
  take(state: string, serverId: string): OAuthAnswer | null | 'forbidden' {
    if (OAUTH_STATE.exec(state)?.[1] !== serverId) return 'forbidden'
    const h = this.held.get(state)
    this.held.delete(state)
    return h && this.now() - h.at <= TTL_MS ? h.answer : null
  }
}

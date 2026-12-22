/** Callers, their scopes, and per-caller rate limits. */
import type { Actor, Agent, Scope, Share } from '@principia/protocol'

export type Caller =
  | { kind: 'owner'; deviceId: string | null }
  | { kind: 'agent'; agent: Agent }
  | { kind: 'guest'; share: Share }
  | { kind: 'public' }

/** a caller as stored with a held call (approvals), re-resolved when it runs */
export type CallerRef = { kind: 'owner'; deviceId: string | null } | { kind: 'agent'; agentId: string } | { kind: 'guest'; shareId: string } | { kind: 'public' }

export function scopeOf(c: Caller): Scope {
  return c.kind
}

export function callerKey(c: Caller): string {
  switch (c.kind) {
    case 'owner':
      return 'owner'
    case 'agent':
      return `agent:${c.agent.id}`
    case 'guest':
      return `guest:${c.share.id}`
    case 'public':
      return 'public'
  }
}

export function refOf(c: Caller): CallerRef {
  switch (c.kind) {
    case 'owner':
      return { kind: 'owner', deviceId: c.deviceId }
    case 'agent':
      return { kind: 'agent', agentId: c.agent.id }
    case 'guest':
      return { kind: 'guest', shareId: c.share.id }
    case 'public':
      return { kind: 'public' }
  }
}

export function actorOf(c: Caller): Actor {
  switch (c.kind) {
    case 'owner':
      return { kind: 'owner', deviceId: c.deviceId }
    case 'agent':
      return { kind: 'agent', agentId: c.agent.id }
    case 'guest':
      return { kind: 'guest', shareId: c.share.id }
    case 'public':
      return { kind: 'system' }
  }
}

export function labelOf(c: Caller): string {
  switch (c.kind) {
    case 'owner':
      return 'the owner'
    case 'agent':
      return `agent ${c.agent.name} (${c.agent.id})`
    case 'guest':
      return `a guest (share ${c.share.id})`
    case 'public':
      return 'an unauthenticated caller'
  }
}

/** Token buckets per caller. */
const RATES: Record<Caller['kind'], { perS: number; burst: number }> = {
  owner: { perS: 20, burst: 200 },
  agent: { perS: 5, burst: 60 },
  guest: { perS: 1, burst: 20 },
  public: { perS: 0.2, burst: 10 },
}

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>()
  private readonly now: () => number
  constructor(now: () => number) {
    this.now = now
  }
  take(c: Caller): boolean {
    const key = callerKey(c)
    const rate = RATES[c.kind]
    const now = this.now()
    const b = this.buckets.get(key) ?? { tokens: rate.burst, at: now }
    b.tokens = Math.min(rate.burst, b.tokens + ((now - b.at) / 1000) * rate.perS)
    b.at = now
    if (b.tokens < 1) {
      this.buckets.set(key, b)
      return false
    }
    b.tokens -= 1
    this.buckets.set(key, b)
    return true
  }
}

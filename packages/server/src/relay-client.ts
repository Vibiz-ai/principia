/**
 * principiad's signed HTTP calls to its relay (push register/unregister/send). Signed with the server's Ed25519 key
 * over relayAuthString(method, <pathname + ?query>, at, sha256(body)) (protocol relay.ts). Pushes carry no content:
 * only the unresolved inbox count as the badge.
 */
import { PushRegister, PushRegisterResult, PushSendResult, VmStatus, OAuthClaimResult, type OAuthAnswer, RELAY_AUTH_HEADERS, RELAY_PATHS, PrincipiaError } from '@principia/protocol'
import type { z } from 'zod'
import { relayAuth, type KeyPair } from './people/crypto.ts'

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

function errorMessage(body: string): string | null {
  try {
    const m = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message
    return typeof m === 'string' ? m.slice(0, 200) : null
  } catch {
    return null
  }
}

export class RelayClient {
  private readonly base: string
  private readonly signer: KeyPair
  private readonly serverId: string
  private readonly fetchImpl: FetchLike
  constructor(o: { relayUrl: string; signer: KeyPair; serverId: string; fetchImpl?: FetchLike }) {
    this.base = o.relayUrl
    this.signer = o.signer
    this.serverId = o.serverId
    this.fetchImpl = o.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
  }

  private post<T extends z.ZodType>(path: string, body: unknown, result: T): Promise<z.infer<T>> {
    return this.call('POST', path, JSON.stringify(body), result)
  }

  private async call<T extends z.ZodType>(method: 'GET' | 'POST', path: string, text: string, result: T): Promise<z.infer<T>> {
    const auth = relayAuth(this.signer, method, path, text)
    const res = await this.fetchImpl(new URL(path, this.base).toString(), {
      method,
      headers: { [RELAY_AUTH_HEADERS.key]: auth.key, [RELAY_AUTH_HEADERS.at]: auth.at, [RELAY_AUTH_HEADERS.sig]: auth.sig, 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: text } : {}),
      signal: AbortSignal.timeout(20_000),
    })
    const out = await res.text()
    if (res.status === 404) throw new PrincipiaError('not_found', `relay ${path}: not found (HTTP 404)`)
    if (res.status === 409) throw new PrincipiaError('conflict', errorMessage(out) ?? 'the relay is already doing this')
    if (!res.ok) throw new PrincipiaError('unavailable', `relay ${path} failed: HTTP ${res.status}`)
    const parsed = result.safeParse(out ? JSON.parse(out) : null)
    if (!parsed.success) throw new PrincipiaError('unavailable', `relay ${path} answered something unexpected`)
    return parsed.data
  }

  /** null: the relay does not manage this server's VM (or is too old to) */
  async vm(): Promise<VmStatus | null> {
    try {
      return await this.call('GET', RELAY_PATHS.vm, '', VmStatus)
    } catch (e) {
      if (e instanceof PrincipiaError && e.code === 'not_found') return null
      throw e
    }
  }

  resizeVm(type: string): Promise<VmStatus> {
    return this.post(RELAY_PATHS.vmResize, { type }, VmStatus)
  }

  /** the answer of an app sign-in once the browser came back; null: not yet */
  async oauthAnswer(state: string): Promise<OAuthAnswer | null> {
    return (await this.post(RELAY_PATHS.oauthClaim, { state }, OAuthClaimResult)).answer
  }

  register(deviceId: string, provider: PushRegister['provider'], token: string): Promise<z.infer<typeof PushRegisterResult>> {
    return this.post(RELAY_PATHS.pushRegister, PushRegister.parse({ serverId: this.serverId, deviceId, provider, token }), PushRegisterResult)
  }

  send(deviceId: string, badge: number): Promise<z.infer<typeof PushSendResult>> {
    return this.post(RELAY_PATHS.pushSend, { serverId: this.serverId, deviceId, badge: Math.min(badge, 9999), collapse: 'inbox' }, PushSendResult)
  }
}

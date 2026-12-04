/**
 * Connect thelastapi (docs/ACCOUNTS.md): the same browser login as `vibiz login`. Principia asks thelastapi for a
 * device code, opens the Authorize page, and polls until the owner approves; the answer is an API key that is saved as
 * the Shared key VIBIZ_API_KEY (the vibiz CLI, SDK and MCP all read it) and sent to the cloud.
 *
 * Pure: fetch, open, sleep and the clock are dependencies, so it is tested without a network or a browser.
 */
import { HiveError } from '../../shared/errors'

export const VIBIZ_API = 'https://thelastapi.dev'
export const VIBIZ_KEY_NAME = 'VIBIZ_API_KEY'

export interface VibizLoginDeps {
  fetch: typeof globalThis.fetch
  /** opens the Authorize page in the browser */
  open(url: string): Promise<void> | void
  sleep?(ms: number): Promise<void>
  now?(): number
  api?: string
  /** shown on thelastapi's Authorize page and as the key's name */
  hostname: string
  os: string
  /** a cancelled login stops at its next poll */
  signal?: AbortSignal
}

export interface VibizLoginResult {
  apiKey: string
  account: string | null
  limited: boolean
}

interface StartBody {
  device_code: string
  user_code: string
  verification_uri_complete: string
  interval: number
  expires_in: number
}

const post = async (d: VibizLoginDeps, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }> => {
  const res = await d.fetch(`${(d.api ?? VIBIZ_API).replace(/\/$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: d.signal
  })
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null }
}

export async function vibizBrowserLogin(d: VibizLoginDeps): Promise<VibizLoginResult> {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = d.now ?? Date.now
  let start: { status: number; body: Record<string, unknown> | null }
  try {
    start = await post(d, '/v1/cli/login', { hostname: d.hostname, os: d.os, cli_version: 'principia' })
  } catch {
    throw new HiveError('adapter_unavailable', 'Could not reach thelastapi. Check your connection and try again.')
  }
  const s = start.body as Partial<StartBody> | null
  if (start.status !== 200 && start.status !== 201) throw new HiveError('adapter_unavailable', `thelastapi did not start the login (HTTP ${start.status}).`)
  if (!s?.device_code || !s.verification_uri_complete || !/^https:\/\//.test(s.verification_uri_complete)) throw new HiveError('adapter_unavailable', 'thelastapi sent an unexpected answer. Try again.')
  await d.open(s.verification_uri_complete)
  const expiresAt = now() + (s.expires_in ?? 600) * 1000
  let interval = Math.max(1, s.interval ?? 5) * 1000
  for (;;) {
    if (d.signal?.aborted) throw new HiveError('canceled', 'The thelastapi login was cancelled.')
    if (now() >= expiresAt) throw new HiveError('conflict', 'The thelastapi login link expired. Click Connect again.')
    await sleep(interval)
    if (d.signal?.aborted) throw new HiveError('canceled', 'The thelastapi login was cancelled.')
    let r: { status: number; body: Record<string, unknown> | null }
    try {
      r = await post(d, '/v1/cli/login/token', { device_code: s.device_code })
    } catch {
      continue // a dropped connection: try again at the next interval
    }
    const b = r.body ?? {}
    if (r.status === 200 && typeof b.api_key === 'string' && b.api_key.startsWith('vz_')) {
      const account = (b.account as { name?: unknown } | undefined)?.name
      const key = b.key as { access?: unknown } | undefined
      return { apiKey: b.api_key, account: typeof account === 'string' ? account : null, limited: key?.access === 'agent' }
    }
    switch (b.error) {
      case 'authorization_pending':
        if (b.reason === 'signup_closed' && typeof b.error_description === 'string') throw new HiveError('forbidden', b.error_description)
        continue
      case 'slow_down':
        interval = (typeof b.interval === 'number' ? b.interval : interval / 1000 + 5) * 1000
        continue
      case 'access_denied':
        throw new HiveError('forbidden', 'The thelastapi login was declined in the browser.')
      case 'expired_token':
        throw new HiveError('conflict', 'The thelastapi login link expired. Click Connect again.')
      default:
        throw new HiveError('adapter_unavailable', `The thelastapi login failed (${typeof b.error === 'string' ? b.error : `HTTP ${r.status}`}).`)
    }
  }
}

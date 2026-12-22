/**
 * Guest (Watch / Work-here) links, in their two shapes:
 *  - direct  `/guest/s/<shareId>#<token>`: principiad serves this page; the token is the bearer
 *  - relay   `/guest#t=<token>&s=<serverId>&g=<guestId>&k=<server box key>` (protocol GUEST_KEY_SALT): the relay
 *            serves the page and the guest reaches principiad through the E2E tunnel with a key derived from the token
 * Every secret sits in the fragment, which the browser never sends anywhere (no server log, no Referer, not the relay).
 */
export interface GuestRelayLink {
  serverId: string
  guestId: string
  /** the server's X25519 public key (base64url): the tunnel proves the server, so the relay cannot sit in between */
  serverBoxPublicKey: string
}

export interface GuestLink {
  /** in the direct shape only */
  shareId: string | null
  token: string
  relay: GuestRelayLink | null
}

const TOKEN_RE = /^[A-Za-z0-9_-]{16,}$/
const KEY_RE = /^[A-Za-z0-9_-]{43}$/
const SERVER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const GUEST_ID_RE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/

/** The guest link this page was opened with, or null for any other address. */
export function parseGuestLink(loc: { pathname: string; hash: string }): GuestLink | null {
  const direct = /^\/guest\/s\/(shr_[0-9A-Za-z]+)\/?$/.exec(loc.pathname)
  if (direct) {
    const token = loc.hash.replace(/^#/, '')
    return TOKEN_RE.test(token) ? { shareId: direct[1]!, token, relay: null } : null
  }
  if (!/^\/guest\/?$/.test(loc.pathname)) return null
  const q = new URLSearchParams(loc.hash.replace(/^#/, ''))
  const token = q.get('t') ?? ''
  const serverId = q.get('s') ?? ''
  const guestId = q.get('g') ?? ''
  const serverBoxPublicKey = q.get('k') ?? ''
  if (!TOKEN_RE.test(token) || !SERVER_ID_RE.test(serverId) || !GUEST_ID_RE.test(guestId) || !KEY_RE.test(serverBoxPublicKey)) return null
  return { shareId: null, token, relay: { serverId, guestId, serverBoxPublicKey } }
}

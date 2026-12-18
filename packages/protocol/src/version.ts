/**
 * Protocol version. MAJOR changes break clients (a client of another major is refused with `version_mismatch`);
 * MINOR changes only add (new commands, new optional fields, new event types). Every HTTP request carries
 * `X-Principia-Protocol: <major>.<minor>`; every response envelope echoes the server's in `meta.protocol`.
 */
export const PROTOCOL_MAJOR = 2
export const PROTOCOL_MINOR = 0
export const PROTOCOL_VERSION = `${PROTOCOL_MAJOR}.${PROTOCOL_MINOR}` as const

/** Parses '2.3' -> {major:2, minor:3}; null when malformed. */
export function parseProtocolVersion(v: string): { major: number; minor: number } | null {
  const m = /^(\d+)\.(\d+)$/.exec(v)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]) }
}

/** A client may talk to this server when the majors match. Older minors are served; newer minors are told what exists. */
export function isCompatible(clientVersion: string): boolean {
  const v = parseProtocolVersion(clientVersion)
  return v !== null && v.major === PROTOCOL_MAJOR
}

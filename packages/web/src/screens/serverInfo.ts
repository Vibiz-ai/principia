/**
 * What this browser knows about its server beyond the device token: the pairing link's name and addresses, and the
 * device id this browser got. The server has no read command for its own name or relay URL, so they are kept from
 * the pairing link (and refreshed whenever this browser starts pairing another device).
 */
import type { PairingQr } from '@principia/protocol'

const BASE_KEY = 'principia.server'
let KEY = BASE_KEY

/**
 * The Mac app holds two servers (the VM and "This Mac"): each keeps its own info. null/'vm' = the original key, so
 * a browser and the VM pairing read what they always did.
 */
export function setServerInfoScope(scope: string | null): void {
  KEY = !scope || scope === 'vm' ? BASE_KEY : `${BASE_KEY}.${scope}`
}

export interface ServerInfo {
  serverId: string | null
  serverName: string | null
  relayUrl: string | null
  tailnetUrl: string | null
  /** this browser's own device id (marks "this browser" in Devices) */
  deviceId: string | null
}

const EMPTY: ServerInfo = { serverId: null, serverName: null, relayUrl: null, tailnetUrl: null, deviceId: null }

export function loadServerInfo(storage: Storage | undefined = globalThis.localStorage): ServerInfo {
  try {
    const raw = storage?.getItem(KEY)
    if (!raw) return EMPTY
    const v = JSON.parse(raw) as Partial<ServerInfo>
    const s = (x: unknown) => (typeof x === 'string' && x ? x : null)
    return { serverId: s(v.serverId), serverName: s(v.serverName), relayUrl: s(v.relayUrl), tailnetUrl: s(v.tailnetUrl), deviceId: s(v.deviceId) }
  } catch {
    return EMPTY
  }
}

/** The VM's name as its pairing saved it, whichever server is on screen (the Mac app's switcher). */
export function vmServerName(storage: Storage | undefined = globalThis.localStorage): string | null {
  const key = KEY
  KEY = BASE_KEY
  try {
    return loadServerInfo(storage).serverName
  } finally {
    KEY = key
  }
}

export function saveServerInfo(patch: Partial<ServerInfo>, storage: Storage | undefined = globalThis.localStorage): ServerInfo {
  const next = { ...loadServerInfo(storage), ...patch }
  try {
    storage?.setItem(KEY, JSON.stringify(next))
  } catch {
    // storage full or blocked: the info is a nicety
  }
  return next
}

export function clearServerInfo(storage: Storage | undefined = globalThis.localStorage): void {
  storage?.removeItem(KEY)
}

export function fromQr(qr: PairingQr): Partial<ServerInfo> {
  return { serverId: qr.serverId, serverName: qr.serverName || null, relayUrl: qr.relayUrl, tailnetUrl: qr.tailnetUrl }
}

/**
 * Pairing: the owner runs `principia device pair` (device.pair.start) and the phone scans the QR, which encodes
 * `principia://pair?d=<base64url JSON PairingQr>`. The phone makes its own keys, calls device.pair.complete with the
 * one-time secret and its public keys, and stores the device token it gets once.
 */
import { PairingQr, type Device, type DevicePlatform } from '@principia/protocol'
import { fromB64u, fromUtf8, toB64u } from './b64u.ts'
import type { DeviceKeys } from './crypto.ts'

/** What the app keeps about the server it is paired with (the token and private keys live in the secure store). */
export interface Pairing {
  serverId: string
  serverName: string
  serverSignPublicKey: string
  serverBoxPublicKey: string
  relayUrl: string | null
  tailnetUrl: string | null
  deviceId: string
  deviceName: string
  pairedAt: string
}

export class PairingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PairingError'
  }
}

/** Accepts the full `principia://pair?d=…` link, an https link with the same `d` param, or the bare `d` value. */
export function parsePairingLink(link: string, now: number = Date.now()): PairingQr {
  const text = link.trim()
  let d: string | null = null
  const m = /[?&]d=([A-Za-z0-9_-]+)/.exec(text)
  if (m) d = m[1]!
  else if (/^[A-Za-z0-9_-]+$/.test(text)) d = text
  if (!d) throw new PairingError('This is not a Principia pairing code.')
  let json: unknown
  try {
    json = JSON.parse(fromUtf8(fromB64u(d)))
  } catch {
    throw new PairingError('The pairing code is damaged. Show a new one on the server.')
  }
  const parsed = PairingQr.safeParse(json)
  if (!parsed.success) throw new PairingError('The pairing code is from a different Principia version or is damaged.')
  if (Date.parse(parsed.data.expiresAt) <= now) throw new PairingError('The pairing code expired. Run the pairing command again.')
  if (!parsed.data.relayUrl && !parsed.data.tailnetUrl) throw new PairingError('The server gave no address to connect to.')
  return parsed.data
}

/** The device.pair.complete args for this QR and these keys. */
export function pairCompleteArgs(qr: PairingQr, keys: DeviceKeys, name: string, platform: DevicePlatform) {
  return {
    pairingId: qr.pairingId,
    secret: qr.secret,
    name: name.slice(0, 80) || 'Phone',
    platform,
    signPublicKey: toB64u(keys.sign.publicKey),
    boxPublicKey: toB64u(keys.box.publicKey),
  }
}

export function pairingFrom(qr: PairingQr, device: Device): Pairing {
  return {
    serverId: qr.serverId,
    serverName: qr.serverName,
    serverSignPublicKey: qr.serverSignPublicKey,
    serverBoxPublicKey: qr.serverBoxPublicKey,
    relayUrl: qr.relayUrl,
    tailnetUrl: qr.tailnetUrl,
    deviceId: device.id,
    deviceName: device.name,
    pairedAt: device.pairedAt,
  }
}

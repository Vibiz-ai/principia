import { PairingQr, PrincipiaError, type Device } from '@principia/protocol'
import { newIdempotencyKey, type PrincipiaClient } from './client.ts'

const TOKEN_KEY = 'principia.token'

export function loadToken(storage: Storage | undefined = globalThis.localStorage): string | null {
  return storage?.getItem(TOKEN_KEY) ?? null
}
export function saveToken(token: string, storage: Storage | undefined = globalThis.localStorage): void {
  storage?.setItem(TOKEN_KEY, token)
}
export function clearToken(storage: Storage | undefined = globalThis.localStorage): void {
  storage?.removeItem(TOKEN_KEY)
}

function b64uDecode(s: string): string {
  const b = s.replace(/-/g, '+').replace(/_/g, '/')
  return new TextDecoder().decode(Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0)))
}

function b64uEncode(bytes: ArrayBuffer): string {
  let s = ''
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Reads a `principia://pair?d=<base64url JSON>` pairing link (what the QR encodes). */
export function parsePairingUri(uri: string): PairingQr {
  let d: string | null = null
  try {
    d = new URL(uri.trim()).searchParams.get('d')
  } catch {
    d = null
  }
  if (!d) throw new PrincipiaError('bad_request', 'not a pairing link', { hint: 'run `principia device pair.start` on the server and paste its link' })
  let json: unknown
  try {
    json = JSON.parse(b64uDecode(d))
  } catch {
    throw new PrincipiaError('bad_request', 'the pairing link is damaged')
  }
  const qr = PairingQr.safeParse(json)
  if (!qr.success) throw new PrincipiaError('bad_request', 'the pairing link is not one this client understands')
  if (Date.parse(qr.data.expiresAt) < Date.now()) throw new PrincipiaError('conflict', 'the pairing link expired', { hint: 'start pairing again' })
  return qr.data
}

/**
 * Pairs this browser as a `web` device. The browser makes its own Ed25519 and X25519 key pairs (WebCrypto) and
 * sends the public halves; the private halves are not extractable and are not kept, because the web client never
 * signs: risky approvals need Face ID on the phone. The device token is kept in localStorage.
 */
export async function pairBrowser(client: PrincipiaClient, uri: string, name: string): Promise<{ device: Device; token: string }> {
  const qr = parsePairingUri(uri)
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new PrincipiaError('bad_request', 'this browser has no WebCrypto (open the page over https or localhost)')
  let sign: CryptoKeyPair
  let box: CryptoKeyPair
  try {
    sign = (await subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair
    box = (await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair
  } catch {
    throw new PrincipiaError('bad_request', 'this browser cannot make Ed25519/X25519 keys', { hint: 'use a current Chrome, Safari or Firefox' })
  }
  const r = await client.cmd(
    'device.pair.complete',
    {
      pairingId: qr.pairingId,
      secret: qr.secret,
      name,
      platform: 'web',
      signPublicKey: b64uEncode(await subtle.exportKey('raw', sign.publicKey)),
      boxPublicKey: b64uEncode(await subtle.exportKey('raw', box.publicKey)),
    },
    { idempotencyKey: newIdempotencyKey() },
  )
  if (r.status !== 'ok') throw new PrincipiaError('conflict', 'pairing is waiting for an approval')
  return r.result
}

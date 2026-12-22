/**
 * What the phone keeps, all in the OS secure store (Keychain / Keystore), this device only:
 *  - the pairing (server keys and addresses, our device id)
 *  - the device token (direct transport) and the X25519 secret (relay tunnel): readable while unlocked
 *  - the Ed25519 secret that signs presence proofs: readable only after Face ID / fingerprint
 */
import * as LocalAuthentication from 'expo-local-authentication'
import * as SecureStore from 'expo-secure-store'
import { fromB64u, toB64u } from '../lib/b64u.ts'
import type { DeviceKeys } from '../lib/crypto.ts'
import type { Pairing } from '../lib/pairing.ts'

const K = {
  pairing: 'principia.pairing',
  token: 'principia.token',
  box: 'principia.box',
  sign: 'principia.sign',
} as const

const plain: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }
const gated: SecureStore.SecureStoreOptions = { ...plain, requireAuthentication: true }

export interface StoredSession {
  pairing: Pairing
  token: string
  boxSecret: Uint8Array
}

/** Risky approvals need biometrics, so pairing does too. */
export async function biometricsReady(): Promise<boolean> {
  return (await LocalAuthentication.hasHardwareAsync()) && (await LocalAuthentication.isEnrolledAsync())
}

export async function saveSession(pairing: Pairing, token: string, keys: DeviceKeys): Promise<void> {
  await SecureStore.setItemAsync(K.sign, toB64u(keys.sign.secret), gated)
  await SecureStore.setItemAsync(K.box, toB64u(keys.box.secret), plain)
  await SecureStore.setItemAsync(K.token, token, plain)
  // written last: its presence means the rest is there
  await SecureStore.setItemAsync(K.pairing, JSON.stringify(pairing), plain)
}

export async function loadSession(): Promise<StoredSession | null> {
  const [p, token, box] = await Promise.all([
    SecureStore.getItemAsync(K.pairing, plain),
    SecureStore.getItemAsync(K.token, plain),
    SecureStore.getItemAsync(K.box, plain),
  ])
  if (!p || !token || !box) return null
  return { pairing: JSON.parse(p) as Pairing, token, boxSecret: fromB64u(box) }
}

/** Reads the presence key; the OS shows Face ID first. Throws if the person cancels. */
export async function readSigningSecret(prompt: string): Promise<Uint8Array> {
  const v = await SecureStore.getItemAsync(K.sign, { ...gated, authenticationPrompt: prompt })
  if (!v) throw new Error('This phone has no signing key. Pair it again.')
  return fromB64u(v)
}

export async function wipeSession(): Promise<void> {
  await SecureStore.deleteItemAsync(K.pairing, plain)
  await Promise.all([SecureStore.deleteItemAsync(K.token, plain), SecureStore.deleteItemAsync(K.box, plain), SecureStore.deleteItemAsync(K.sign, gated)])
}

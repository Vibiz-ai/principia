import { PGlite } from '@electric-sql/pglite'
import { newId, RELAY_AUTH_HEADERS } from '@principia/protocol'
import type { Hono } from 'hono'
import { generateBoxKeyPair, generateSignKeyPair, signRelayRequest, type KeyPair, type PeerIdentityKeys } from '../src/crypto.ts'
import { RelayStore, sqliteAdapter, type SqlAdapter } from '../src/store.ts'

/** A real Postgres (PGlite, in-process WASM) behind the same adapter shape as `pg`. */
export async function pgliteAdapter(): Promise<SqlAdapter> {
  const db = new PGlite()
  return {
    dialect: 'postgres',
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      return (await db.query<T>(sql, params)).rows
    },
    async close() {
      await db.close()
    },
  }
}

export const BACKENDS = [
  { name: 'sqlite', make: () => sqliteAdapter(':memory:') },
  { name: 'postgres (pglite)', make: pgliteAdapter },
] as const

export async function makeStore(make: () => Promise<SqlAdapter>): Promise<RelayStore> {
  const s = new RelayStore(await make())
  await s.migrate()
  return s
}

export function identity(): PeerIdentityKeys {
  return { sign: generateSignKeyPair(), box: generateBoxKeyPair() }
}

export const deviceId = () => newId('device')

/** A clock tests can move. */
export function clock(start = Date.parse('2026-12-18T09:00:00.000Z')) {
  let t = start
  return { now: () => t, advance: (ms: number) => (t += ms), iso: () => new Date(t).toISOString() }
}

/** Call the Hono app with a correctly signed request. */
export async function signedCall(
  app: Hono<any>,
  signer: KeyPair,
  method: string,
  path: string,
  body: unknown,
  opts: { at?: string; tamper?: (h: Record<string, string>) => void } = {},
): Promise<{ status: number; json: any }> {
  const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  // the signed target is pathname + query (protocol relayAuthTarget)
  const auth = signRelayRequest(signer, method, path, raw, opts.at)
  const headers: Record<string, string> = {
    [RELAY_AUTH_HEADERS.key]: auth.key,
    [RELAY_AUTH_HEADERS.at]: auth.at,
    [RELAY_AUTH_HEADERS.sig]: auth.sig,
    'content-type': 'application/json',
  }
  opts.tamper?.(headers)
  const res = await app.request(`http://relay${path}`, { method, headers, ...(method === 'GET' ? {} : { body: raw }) })
  return { status: res.status, json: await res.json() }
}

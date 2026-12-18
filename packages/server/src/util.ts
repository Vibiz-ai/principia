import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** Injectable time source: tests drive the scheduler and limits with a fake one. */
export interface Clock {
  now(): number
}
export const systemClock: Clock = { now: () => Date.now() }

export const iso = (ms: number): string => new Date(ms).toISOString()

export const sha256Hex = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex')

export const b64u = (b: Buffer | Uint8Array): string => Buffer.from(b).toString('base64url')

/** A random token (base64url, no padding). 32 bytes -> 43 chars. */
export const randomToken = (bytes = 32): string => b64u(randomBytes(bytes))

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Serializes async work per key (git operations on one main checkout, one agent's state changes). */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>()
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => undefined)
    this.tails.set(key, tail)
    try {
      return await next
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}

export function slugify(s: string): string {
  const out = s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return out || 'x'
}

export const json = (v: unknown): string => JSON.stringify(v)
export const parseJson = <T>(s: string | null | undefined, fallback: T): T => {
  if (s == null) return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

/** Cursor paging over time-sortable ids, newest first. The cursor is the last id returned. */
export const encodeCursor = (id: string): string => Buffer.from(id).toString('base64url')
export const decodeCursor = (c: string | undefined): string | null => (c ? Buffer.from(c, 'base64url').toString() : null)

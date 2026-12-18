/**
 * The unix socket's auth (protocol api.ts OWNER_TOKEN_NAME). Without native code we cannot ask the kernel who is on
 * the other end of the socket, so:
 *  - the run dir (and the socket's dir) must be a directory owned by the service user with no group/other bits;
 *    principiad refuses to start otherwise
 *  - the socket itself is 0600
 *  - owner-scope calls over the socket need the owner token, which principiad writes 0600 next to the socket on
 *    every start (the CLI reads it on its own); agents only ever get their own agent token
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { OWNER_TOKEN_NAME } from '@principia/protocol'

export class UnsafeRunDirError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeRunDirError'
  }
}

/** Create `dir` 0700 if missing; refuse (throw) if it is not ours, not a directory, or open to group/others. */
export function ensurePrivateDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (st.isSymbolicLink()) throw new UnsafeRunDirError(`${dir} is a symlink; the run dir must be a real directory`)
  if (!st.isDirectory()) throw new UnsafeRunDirError(`${dir} is not a directory`)
  const uid = process.getuid?.()
  if (uid !== undefined && st.uid !== uid) throw new UnsafeRunDirError(`${dir} is owned by uid ${st.uid}, not by this user (uid ${uid}); refusing to put the socket there`)
  if ((st.mode & 0o077) !== 0) {
    throw new UnsafeRunDirError(`${dir} has mode ${(st.mode & 0o777).toString(8)}; it must be 0700 (chmod 700 ${dir}) before principiad puts its socket there`)
  }
}

export function ownerTokenPath(socketPath: string): string {
  return join(dirname(socketPath), OWNER_TOKEN_NAME)
}

/** A fresh owner token, written 0600 (atomically: never readable by anyone else, even for a moment). */
export function writeOwnerToken(socketPath: string): string {
  const token = `own_${randomBytes(32).toString('base64url')}`
  const path = ownerTokenPath(socketPath)
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, token + '\n', { mode: 0o600, flag: 'wx' })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  return token
}

export function removeOwnerToken(socketPath: string, token: string): void {
  // only our own: a newer principiad may already have written its token
  try {
    const path = ownerTokenPath(socketPath)
    const cur = existsSync(path) ? readFileSync(path, 'utf8').trim() : null
    if (cur === token) unlinkSync(path)
  } catch {
    /* best effort */
  }
}

/** Constant-time comparison with the current owner token (null = none issued yet: nothing matches). */
export function isOwnerToken(current: string | null, presented: string | null | undefined): boolean {
  if (!current || !presented) return false
  const a = Buffer.from(current)
  const b = Buffer.from(presented)
  return a.length === b.length && timingSafeEqual(a, b)
}

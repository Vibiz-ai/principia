/** Pictures sent in messages: they arrive in parts (one relay frame each) and are kept as files the agents can open. */
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type ArgsOf, IMAGE_ID, IMAGE_MAX_BYTES, IMAGE_PART_CHARS, PrincipiaError, type ResultOf } from '@principia/protocol'

type Mime = ArgsOf<'image.upload'>['mime']
const EXT: Record<Mime, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }
const MIME: Record<string, Mime> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }
const TTL_MS = 10 * 60_000
const MAX_UPLOADS = 16
const KEEP_MS = 90 * 24 * 3600_000

/** What the bytes are, whatever the sender said. */
function sniff(b: Buffer): Mime | null {
  if (b.length < 12) return null
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif'
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

interface Upload {
  parts: (Buffer | undefined)[]
  at: number
  /** the file, once every part is here: a retried last part gets the same answer */
  saved: Promise<string> | null
}

export class Images {
  readonly dir: string
  private readonly uploads = new Map<string, Upload>()

  constructor(dir: string) {
    this.dir = dir
  }

  /** One part of a picture; the file's path once all parts are here, else null. */
  async part(owner: string, a: ArgsOf<'image.upload'>): Promise<string | null> {
    if (a.part >= a.parts) throw new PrincipiaError('invalid_args', 'part must be below parts')
    const now = Date.now()
    for (const [k, u] of this.uploads) if (now - u.at > TTL_MS) this.uploads.delete(k)
    const key = `${owner}:${a.uploadId}`
    let u = this.uploads.get(key)
    if (!u) {
      if (this.uploads.size >= MAX_UPLOADS) {
        const done = [...this.uploads].find(([, x]) => x.saved)
        if (!done) throw new PrincipiaError('rate_limited', 'too many pictures at once')
        this.uploads.delete(done[0])
      }
      u = { parts: new Array<Buffer | undefined>(a.parts).fill(undefined), at: now, saved: null }
      this.uploads.set(key, u)
    }
    if (u.saved) return u.saved
    if (u.parts.length !== a.parts) throw new PrincipiaError('invalid_args', 'the number of parts changed')
    u.parts[a.part] = Buffer.from(a.data, 'base64')
    if (u.parts.some((p) => !p)) return null
    u.saved = this.save(Buffer.concat(u.parts as Buffer[]))
    u.parts = []
    u.saved.catch(() => this.uploads.delete(key))
    return u.saved
  }

  private async save(b: Buffer): Promise<string> {
    if (b.length > IMAGE_MAX_BYTES) throw new PrincipiaError('too_large', 'the picture is larger than 10 MB')
    const mime = sniff(b)
    if (!mime) throw new PrincipiaError('invalid_args', 'not a JPEG, PNG, WebP or GIF picture')
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    void this.prune()
    const path = join(this.dir, `img_${randomBytes(10).toString('hex')}.${EXT[mime]}`)
    await writeFile(path, b, { mode: 0o600, flag: 'wx' })
    return path
  }

  private async prune(): Promise<void> {
    for (const f of await readdir(this.dir).catch(() => [])) {
      if (!IMAGE_ID.test(f)) continue
      const p = join(this.dir, f)
      const s = await stat(p).catch(() => null)
      if (s && Date.now() - s.mtimeMs > KEEP_MS) await rm(p, { force: true }).catch(() => undefined)
    }
  }

  async get(id: string, part: number): Promise<ResultOf<'image.get'>> {
    if (!IMAGE_ID.test(id)) throw new PrincipiaError('invalid_args', 'not a picture id')
    const b = await readFile(join(this.dir, id)).catch(() => null)
    if (!b) throw new PrincipiaError('not_found', 'this picture is no longer on the VM')
    const all = b.toString('base64')
    const parts = Math.max(1, Math.ceil(all.length / IMAGE_PART_CHARS))
    if (part >= parts) throw new PrincipiaError('invalid_args', 'no such part')
    return { mime: MIME[id.slice(id.lastIndexOf('.') + 1)]!, part, parts, data: all.slice(part * IMAGE_PART_CHARS, (part + 1) * IMAGE_PART_CHARS) }
  }
}

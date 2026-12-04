/**
 * CLI-FIRST.md §12.5: `artifact share`. The Mac uploads one file of a business's artifacts; the cloud keeps it under
 * <dataDir>/shares and serves it at /s/<token> until it expires (7 days by default, 30 at most). The cloud keeps only
 * the token's SHA-256: the link is in the create's answer and nowhere else. Served with a sandbox CSP, no sniffing, no
 * referrer and noindex, so a shared HTML page cannot run script on this origin. Expired shares are swept on the way.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import { CLOUD_LIMITS, SHARE_DEFAULT_S, SHARE_MAX_S, SHARE_TOKEN_RE, type ShareCreated, type ShareView } from '../../shared/cloud'
import type { ControlDb } from './db'
import { iso, newId } from './db'
import { ApiError, badRequest, notFound } from './http'

const ShareCreateSchema = z
  .object({
    companyId: z.string().regex(/^co_[A-Za-z0-9_-]{1,80}$/),
    artifactId: z.string().regex(/^art_[A-Za-z0-9_-]{1,80}$/),
    name: z.string().trim().min(1).max(200),
    mime: z.string().trim().min(1).max(120).regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i),
    dataBase64: z.string().max(Math.ceil((CLOUD_LIMITS.shareFileBytes * 4) / 3) + 8),
    expiresInS: z.number().int().min(60).max(SHARE_MAX_S).optional()
  })
  .strict()

/** The JSON body a share create may be (the file as base64 plus the fields). */
export const SHARE_BODY_BYTES = Math.ceil((CLOUD_LIMITS.shareFileBytes * 4) / 3) + 64 * 1024

const hash = (token: string): string => createHash('sha256').update(token).digest('hex')

interface Row {
  id: string
  company_id: string
  artifact_id: string
  name: string
  mime: string
  bytes: number
  created_at: string
  expires_at: string
  views: number
}
const view = (r: Row): ShareView => ({ id: r.id, companyId: r.company_id, artifactId: r.artifact_id, name: r.name, mime: r.mime, bytes: Number(r.bytes), createdAt: r.created_at, expiresAt: r.expires_at, views: Number(r.views) })

/** Types a browser may show inline; everything else downloads. Never HTML/SVG inline (script), whatever the CSP. */
const INLINE = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|video\/(mp4|quicktime|webm)|audio\/(mpeg|mp4|wav|ogg))$/i

export interface Shares {
  create(raw: unknown, publicUrl: string): ShareCreated
  list(companyId?: string | null): ShareView[]
  remove(id: string): { removed: boolean }
  open(token: string, res: ServerResponse, head: boolean): void
  sweep(): number
}

export function createShares(db: ControlDb, dataDir: string, now: () => Date): Shares {
  const dir = join(dataDir, 'shares')
  const fileOf = (id: string): string => join(dir, `${id.replace(/[^A-Za-z0-9_-]/g, '')}.bin`)
  const sweep = (): number => {
    const gone = db.all<{ id: string }>('SELECT id FROM shares WHERE expires_at <= ?', iso(now()))
    for (const g of gone) {
      rmSync(fileOf(g.id), { force: true })
      db.run('DELETE FROM shares WHERE id = ?', g.id)
    }
    return gone.length
  }
  return {
    create(raw, publicUrl) {
      const r = ShareCreateSchema.safeParse(raw)
      if (!r.success) throw badRequest(`Bad share: ${r.error.issues[0]?.path.join('.') ?? ''} ${r.error.issues[0]?.message ?? ''}`.trim())
      const data = Buffer.from(r.data.dataBase64, 'base64')
      if (!data.length) throw badRequest('The file is empty.')
      if (data.length > CLOUD_LIMITS.shareFileBytes) throw new ApiError('payload_too_large', `A shared file is at most ${Math.round(CLOUD_LIMITS.shareFileBytes / 1024 / 1024)} MB.`)
      sweep()
      const id = newId('shr_')
      const token = randomBytes(32).toString('base64url')
      const created = now()
      const expires = new Date(created.getTime() + (r.data.expiresInS ?? SHARE_DEFAULT_S) * 1000)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(fileOf(id), data, { mode: 0o600 })
      db.run(
        'INSERT INTO shares (id, token_hash, company_id, artifact_id, name, mime, bytes, created_at, expires_at, views) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
        id, hash(token), r.data.companyId, r.data.artifactId, r.data.name, r.data.mime.toLowerCase(), data.length, iso(created), iso(expires)
      )
      const row = db.get<Row>('SELECT * FROM shares WHERE id = ?', id)!
      return { ...view(row), url: `${publicUrl.replace(/\/+$/, '')}/s/${token}` }
    },
    list(companyId) {
      sweep()
      const rows = companyId ? db.all<Row>('SELECT * FROM shares WHERE company_id = ? ORDER BY created_at DESC', companyId) : db.all<Row>('SELECT * FROM shares ORDER BY created_at DESC')
      return rows.map(view)
    },
    remove(id) {
      const had = db.get<{ id: string }>('SELECT id FROM shares WHERE id = ?', id)
      if (!had) throw notFound('No such share.')
      rmSync(fileOf(id), { force: true })
      db.run('DELETE FROM shares WHERE id = ?', id)
      return { removed: true }
    },
    open(token, res, head) {
      const gone = (): void => {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow' })
        res.end(head ? undefined : 'This link has expired or was removed.')
      }
      if (!SHARE_TOKEN_RE.test(token)) return gone()
      const row = db.get<Row>('SELECT * FROM shares WHERE token_hash = ?', hash(token))
      if (!row) return gone()
      if (row.expires_at <= iso(now())) {
        sweep()
        return gone()
      }
      let body: Buffer
      try {
        body = readFileSync(fileOf(row.id))
      } catch {
        return gone()
      }
      if (!head) db.run('UPDATE shares SET views = views + 1 WHERE id = ?', row.id)
      const inline = INLINE.test(row.mime)
      const safeName = row.name.replace(/[^\x20-\x7e]|["\\]/g, '_')
      res.writeHead(200, {
        'content-type': inline ? row.mime : 'application/octet-stream',
        'content-length': String(body.length),
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
        'content-security-policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow',
        'x-frame-options': 'DENY',
        'cross-origin-resource-policy': 'same-origin'
      })
      res.end(head ? undefined : body)
    },
    sweep
  }
}

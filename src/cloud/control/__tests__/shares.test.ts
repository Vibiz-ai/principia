/** CLI-FIRST.md §12.5: shared artifacts on the cloud (a Mac device creates, lists and removes; the link opens the file). */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CLOUD_LIMITS } from '../../../shared/cloud'
import { startHarness, type Harness } from './harness'

let h: Harness | null = null
afterEach(async () => {
  await h?.close()
  h = null
})

const body = (o: Record<string, unknown> = {}) => ({ companyId: 'co_acme', artifactId: 'art_1', name: 'report.pdf', mime: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4 numbers').toString('base64'), ...o })

describe('shares (POST /v1/shares, GET /s/:token)', () => {
  it('a Mac device shares a file; the link opens it until it expires; only the hash of the link is kept', async () => {
    let now = new Date('2026-12-04T10:00:00Z')
    h = await startHarness({ now: () => now })
    const dev = await h.pair()
    const r = await h.call('POST', '/v1/shares', { token: dev, body: body({ expiresInS: 3600 }) })
    expect(r.status).toBe(201)
    expect(r.json).toMatchObject({ id: expect.stringMatching(/^shr_/), companyId: 'co_acme', name: 'report.pdf', bytes: 16, expiresAt: '2026-12-04T11:00:00.000Z', views: 0 })
    const url = new URL(r.json.url as string)
    expect(url.pathname).toMatch(/^\/s\/[A-Za-z0-9_-]{43}$/)
    const token = url.pathname.slice(3)
    // the cloud keeps the hash, never the link
    const row = h.app.ctx.db.get<{ token_hash: string }>('SELECT token_hash FROM shares')!
    expect(row.token_hash).not.toContain(token)
    expect(JSON.stringify(h.app.ctx.db.all('SELECT * FROM shares'))).not.toContain(token)

    const open = await h.call('GET', url.pathname)
    expect(open.status).toBe(200)
    expect(open.text).toBe('%PDF-1.4 numbers')
    expect(open.headers.get('content-type')).toBe('application/pdf')
    expect(open.headers.get('content-security-policy')).toContain('sandbox')
    expect(open.headers.get('x-robots-tag')).toContain('noindex')
    expect(open.headers.get('referrer-policy')).toBe('no-referrer')
    expect(open.headers.get('content-disposition')).toContain('inline')

    const list = await h.call('GET', '/v1/shares?companyId=co_acme', { token: dev })
    expect(list.json).toEqual([expect.objectContaining({ id: r.json.id, views: 1 })])
    expect(JSON.stringify(list.json)).not.toContain(token)
    expect((await h.call('GET', '/v1/shares?companyId=co_other', { token: dev })).json).toEqual([])

    // a wrong token and an expired link both read as gone
    expect((await h.call('GET', `/s/${'x'.repeat(43)}`)).status).toBe(404)
    now = new Date('2026-12-04T11:00:01Z')
    expect((await h.call('GET', url.pathname)).status).toBe(404)
    expect(h.app.ctx.db.all('SELECT * FROM shares')).toEqual([])
    expect(readdirSync(join(h.dir, 'shares'))).toEqual([])
  })

  it('html and other types download instead of rendering; delete stops the link at once', async () => {
    h = await startHarness()
    const dev = await h.pair()
    const r = await h.call('POST', '/v1/shares', { token: dev, body: body({ name: 'page.html', mime: 'text/html', dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64') }) })
    const path = new URL(r.json.url as string).pathname
    const open = await h.call('GET', path)
    expect(open.headers.get('content-type')).toBe('application/octet-stream')
    expect(open.headers.get('content-disposition')).toMatch(/^attachment/)
    const del = await h.call('DELETE', `/v1/shares/${r.json.id}`, { token: dev })
    expect(del.status).toBe(200)
    expect((await h.call('GET', path)).status).toBe(404)
    expect(existsSync(join(h.dir, 'shares', `${r.json.id}.bin`))).toBe(false)
    expect((await h.call('DELETE', `/v1/shares/${r.json.id}`, { token: dev })).status).toBe(404)
  })

  it('only a Mac device shares; bad bodies and too-big files are refused; at most 30 days', async () => {
    h = await startHarness()
    const dev = await h.pair()
    expect((await h.call('POST', '/v1/shares', { body: body() })).status).toBe(401)
    expect((await h.call('GET', '/v1/shares')).status).toBe(401)
    expect((await h.call('POST', '/v1/shares', { token: dev, body: body({ companyId: '../x' }) })).status).toBe(400)
    expect((await h.call('POST', '/v1/shares', { token: dev, body: body({ extra: 1 }) })).status).toBe(400)
    expect((await h.call('POST', '/v1/shares', { token: dev, body: body({ expiresInS: 31 * 86400 }) })).status).toBe(400)
    expect((await h.call('POST', '/v1/shares', { token: dev, body: body({ dataBase64: '' }) })).status).toBe(400)
    const big = Buffer.alloc(CLOUD_LIMITS.shareFileBytes + 1, 1).toString('base64')
    const tooBig = await h.call('POST', '/v1/shares', { token: dev, body: body({ dataBase64: big }) })
    expect([400, 413]).toContain(tooBig.status)
  })
})

/** CLI-FIRST.md §12.1: Principia only ever reads thelastapi, through a fixed allowlist of vibiz commands. */
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { normalizeSlug, parseStatus, VIBIZ_READS, VIBIZ_WRITE_VERBS } from '../vibiz'

describe('the vibiz allowlist', () => {
  it('has no write verb as any token, and is the only argv the reader runs', () => {
    const tokens = Object.values(VIBIZ_READS).flat()
    for (const t of tokens) expect(VIBIZ_WRITE_VERBS as readonly string[], t).not.toContain(t.replace(/^--/, ''))
    // the reader builds argv from VIBIZ_READS alone: no request value is ever spread into it
    const src = fs.readFileSync(new URL('../vibiz.ts', import.meta.url), 'utf8')
    const execs = src.match(/this\.d\.exec\(\[[^\]]*\]/g) ?? []
    expect(execs).toEqual(["this.d.exec([this.d.bin ?? 'vibiz', ...VIBIZ_READS[part]"])
  })
  it('slugs are checked', () => {
    expect(normalizeSlug(' Acme-Shop ')).toBe('acme-shop')
    for (const bad of ['', '-x', 'a b', 'a;rm', '../x', 'x'.repeat(80), 42]) expect(() => normalizeSlug(bad), String(bad)).toThrow()
  })
  it('reads status text: url, resources, the live deployment', () => {
    const s = parseStatus('Acme  (prj_1)\n  https://acme.vibiz.app\n  ● hosting  ready\n\n  deployments\n  ● dpl_2 production ready https://acme.vibiz.app ← live\n  ● dpl_1 production ready\n')
    expect(s).toMatchObject({ url: 'https://acme.vibiz.app', resources: [{ type: 'hosting', status: 'ready' }] })
    expect(s?.live).toContain('dpl_2')
  })
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { searchSessions, snippetAround } from './search'

const line = (o: unknown): string => JSON.stringify(o)
const you = (text: string, cwd = '/Users/me/Projects/shop') => line({ type: 'user', promptSource: 'typed', cwd, message: { role: 'user', content: text } })
const claude = (text: string) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }, { type: 'tool_use', name: 'Bash', input: { command: 'stripe webhook secret' } }] } })
const tool = (text: string) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: text }] } })

function roots(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psearch-'))
  const dir = path.join(root, '-Users-me-Projects-shop')
  fs.mkdirSync(dir)
  const write = (id: string, lines: string[], ageMin: number) => {
    const f = path.join(dir, `${id}.jsonl`)
    fs.writeFileSync(f, lines.join('\n') + '\n')
    const t = new Date(Date.now() - ageMin * 60_000)
    fs.utimesSync(f, t, t)
  }
  write('aaaaaaaa-0001', [you('Fix the checkout page'), claude('The Stripe webhook was missing the signing secret, so I added it.'), tool('stripe secret in a tool result')], 60)
  write('aaaaaaaa-0002', [you('Why does the Stripe webhook fail on staging?'), claude('Looking at it.')], 5)
  write('aaaaaaaa-0003', [you('Write the newsletter'), claude('Done.'), tool('the stripe webhook')], 1)
  return root
}

describe('search inside Claude sessions', () => {
  it('finds every word in what you typed or Claude wrote, newest first, never in tool output', async () => {
    const root = roots()
    for (const rg of [null, '/opt/homebrew/bin/rg']) {
      if (rg && !fs.existsSync(rg)) continue
      const r = await searchSessions({ roots: [root], query: 'stripe WEBHOOK', rg })
      expect(r.hits.map((h) => h.id)).toEqual(['aaaaaaaa-0002', 'aaaaaaaa-0001'])
      expect(r.hits[0]).toMatchObject({ title: 'Why does the Stripe webhook fail on staging?', role: 'you', cwd: '/Users/me/Projects/shop' })
      expect(r.hits[1]).toMatchObject({ title: 'Fix the checkout page', role: 'claude', snippet: 'The Stripe webhook was missing the signing secret, so I added it.' })
    }
    expect((await searchSessions({ roots: [root], query: 'signing secret', rg: null })).hits.map((h) => h.id)).toEqual(['aaaaaaaa-0001'])
    expect((await searchSessions({ roots: [root], query: 'a', rg: null })).hits).toEqual([])
  })

  it('snips around the first match', () => {
    const text = `${'x'.repeat(300)} the needle is here ${'y'.repeat(300)}`
    const s = snippetAround(text, ['needle'])
    expect(s.startsWith('…')).toBe(true)
    expect(s).toContain('needle is here')
    expect(s.length).toBeLessThan(170)
  })
})

describe('search inside Codex sessions, and only in a business folder', () => {
  const ID = '01a169ab-7ae7-7503-9c0e-132fe07c722f'
  function codexRoot(cwd: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pcodex-'))
    const dir = path.join(root, '2026', '10', '23')
    fs.mkdirSync(dir, { recursive: true })
    const msg = (role: string, type: string, text: string) => line({ type: 'response_item', payload: { type: 'message', role, content: [{ type, text }] } })
    fs.writeFileSync(
      path.join(dir, `rollout-2026-10-23T18-50-09-${ID}.jsonl`),
      [
        line({ type: 'session_meta', payload: { id: ID, cwd, base_instructions: { text: 'invoice webhook rules' } } }),
        msg('user', 'input_text', `<environment_context>\n<cwd>${cwd}</cwd> invoice webhook</environment_context>`),
        msg('user', 'input_text', 'Make the invoice page'),
        msg('assistant', 'output_text', 'The invoice webhook now retries three times.')
      ].join('\n') + '\n'
    )
    return root
  }

  it('finds Codex answers, skips its own wrappers, and filters by folder', async () => {
    const { underAny } = await import('./search')
    const cx = codexRoot('/Users/me/Projects/billing/api')
    const claudeRoot = roots()
    const r = await searchSessions({ roots: [claudeRoot], codexRoots: [cx], query: 'invoice webhook', rg: null })
    expect(r.hits).toHaveLength(1)
    expect(r.hits[0]).toMatchObject({ id: ID, engine: 'codex', title: 'Make the invoice page', role: 'claude', cwd: '/Users/me/Projects/billing/api', matches: 1 })
    // scoped to a business: only sessions run in its folders
    expect((await searchSessions({ roots: [claudeRoot], codexRoots: [cx], query: 'invoice', rg: null, folders: ['/Users/me/Projects/billing'] })).hits.map((h) => h.id)).toEqual([ID])
    expect((await searchSessions({ roots: [claudeRoot], codexRoots: [cx], query: 'invoice', rg: null, folders: ['/Users/me/Projects/bill'] })).hits).toEqual([])
    expect((await searchSessions({ roots: [claudeRoot], codexRoots: [cx], query: 'stripe webhook', rg: null, folders: ['/Users/me/Projects/shop'] })).hits.map((h) => h.engine)).toEqual(['claude', 'claude'])
    expect((await searchSessions({ roots: [claudeRoot], codexRoots: [cx], query: 'stripe', rg: null, folders: [] })).hits).toEqual([])
    expect(underAny('/a/b', ['/a/'])).toBe(true)
    expect(underAny('/ab', ['/a'])).toBe(false)
  })

  it('finds one Codex session by id with its folder (Resume)', async () => {
    const { findCodexSession } = await import('./codex')
    const cx = codexRoot('/Users/me/Projects/billing')
    expect(findCodexSession([cx], ID.toUpperCase())).toMatchObject({ cwd: '/Users/me/Projects/billing' })
    expect(findCodexSession([cx], '01a169ab-0000-0000-0000-000000000000')).toBeNull()
  })
})

describe('scoped search reads only that business', () => {
  it('maps a folder to Claude project dir names and skips Principia preambles in Codex', async () => {
    const { claudeDirName, transcriptFiles } = await import('./search')
    const { codexLineText } = await import('./codex')
    expect(claudeDirName('/Users/me/Projects/shop.io/')).toBe('-Users-me-Projects-shop-io')
    const root = roots()
    expect(transcriptFiles([root], ['/Users/me/Projects/shop'])).toHaveLength(3)
    expect(transcriptFiles([root], ['/Users/me/Projects/sho'])).toHaveLength(0)
    expect(transcriptFiles([root], ['/Users/me'])).toHaveLength(3)
    const msg = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
    expect(codexLineText(msg('Save files you create for the user (images) in $ARTIFACTS_DIR (/a).\nKeys…\n\nFind the PR links'))).toEqual({ role: 'you', text: 'Find the PR links' })
    expect(codexLineText(msg('Save files you create for the user (images) in $ARTIFACTS_DIR (/a).'))).toBeNull()
  })
})

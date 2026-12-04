/**
 * CLI-FIRST.md §12.5: the new browser ops (eval, upload, download, cookies, pdf, device) through runBrowserTool, the
 * device presets, and where command-made files may come from (uploads) and go (artifacts).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BROWSER_READ_TOOLS, BROWSER_TOOL_DEFS, BROWSER_TOOLS, type BrowserTabView } from '../../../shared/browser'
import { CdpDriver } from '../driver'
import { deviceFrom, DEVICES } from '../devices'
import { runBrowserTool, TAKEOVER_MESSAGE, type BrowserExtras, type CompanyBrowser, type CookieSet, type CookieView } from '../tools'
import { ownerFolder, ownerOfScope, saveArtifact, uploadRefusal } from '../../artifactSave'
import { FakeCdp } from './fakeCdp'

let tmp: string
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'principia-bx-')))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

class FakeExtras implements BrowserExtras {
  jar: CookieView[] = [{ name: 'sid', value: 'secret-session', valueLength: 14, domain: '.acme.test', path: '/', secure: true, httpOnly: true, sameSite: 'lax', expires: null }]
  setCalls: CookieSet[] = []
  saved: { name: string; data: Buffer }[] = []
  fetched: string[] = []
  body = Buffer.from('%PDF-1.4 fake')
  cookies = {
    list: async (f: { url?: string; domain?: string }) => this.jar.filter((c) => !f.domain || c.domain.includes(f.domain)),
    set: async (c: CookieSet) => void this.setCalls.push(c),
    clear: async () => this.jar.splice(0).length
  }
  saveArtifact = (name: string, data: Buffer) => (this.saved.push({ name, data }), { path: `/art/co_acme/browser/${name}`, id: 'art_1' })
  fetch = async (url: string) => (this.fetched.push(url), { data: this.body, name: null, mime: 'application/pdf', finalUrl: url })
  uploadRefusal = (file: string): string | null => (file.includes('.ssh') ? 'hidden' : null)
}

class FakeBrowser implements CompanyBrowser {
  cdp = new FakeCdp()
  d = new CdpDriver(this.cdp, { timeoutMs: 200 })
  over = false
  extras: BrowserExtras | undefined = new FakeExtras()
  tabList: BrowserTabView[] = [{ id: 't1', url: 'https://acme.test/', title: 'Acme', loading: false, canGoBack: false, canGoForward: false }]
  constructor() {
    this.cdp.on('Accessibility.getFullAXTree', () => ({
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['f', 'l'] },
        { nodeId: 'f', parentId: '1', role: { value: 'button' }, name: { value: 'Choose file' }, backendDOMNodeId: 101 },
        { nodeId: 'l', parentId: '1', role: { value: 'link' }, name: { value: 'Invoice' }, backendDOMNodeId: 102 }
      ]
    }))
    this.cdp.on('Runtime.evaluate', (p) => {
      const e = String(p.expression)
      if (e === 'document.title') return { result: { value: 'Acme home' } }
      if (e.includes('throw')) return { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom\n at x' } } }
      if (e.includes('navigator.userAgent')) return { result: { value: 'Mozilla/5.0 Chrome' } }
      if (e.includes('big')) return { result: { value: 'x'.repeat(40_000) } }
      return { result: { value: { title: 'Acme', url: 'https://acme.test/' } } }
    })
    this.cdp.on('DOM.resolveNode', (p) => ({ object: { objectId: `obj${p.backendNodeId}` } }))
    this.cdp.on('Runtime.callFunctionOn', (p) => {
      const fn = String(p.functionDeclaration)
      if (fn.includes('tagName')) return { result: { value: p.objectId === 'obj101' ? 'file' : 'a' } }
      if (fn.includes('href')) return { result: { value: 'https://acme.test/invoice.pdf' } }
      return { result: { value: 1 } }
    })
    this.cdp.on('Page.printToPDF', () => ({ data: Buffer.from('%PDF-1.7 page').toString('base64') }))
    this.cdp.on('DOM.getContentQuads', () => ({ quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }))
  }
  takeover = (): boolean => this.over
  driver = async (): Promise<{ tabId: string; driver: CdpDriver }> => ({ tabId: 't1', driver: this.d })
  openTab = async (): Promise<string> => 't2'
  selectTab = (): void => undefined
  closeTab = (): void => undefined
  tabs = (): BrowserTabView[] => this.tabList
  activeTabId = (): string => 't1'
  nav = async (): Promise<void> => undefined
  checkUrl = (u: string) => (/^(file|ftp):/.test(u) ? { ok: false as const, reason: `${u.split(':')[0]}: addresses are blocked` } : u.includes('127.0.0.1:9') ? { ok: false as const, reason: "That address is Principia's own" } : { ok: true as const, url: u })
  screenshot = async () => ({ path: '/x.png', jpegBase64: 'AAAA' })
  writeSnapshot = (): string => '/snap.md'
  takeDownloadNotes = (): string[] => []
}

const caller = { agent: 'Claude', sessionKey: 'pane:s_1', activity: () => undefined }
const text = (r: { content: { type: string; text?: string }[] }): string => r.content.map((c) => c.text ?? '').join('\n')
const refOf = async (b: FakeBrowser, name: string): Promise<string> => {
  const s = text(await runBrowserTool(b, caller, 'browser_snapshot', {}))
  const m = new RegExp(`"${name}" \\[ref=(e\\d+)\\]`).exec(s)
  if (!m) throw new Error(s)
  return m[1]!
}

describe('the new browser tools (§12.5)', () => {
  it('are MCP tools too, and only pdf is a read that works during a takeover', () => {
    for (const t of ['browser_eval', 'browser_upload', 'browser_download', 'browser_cookies', 'browser_pdf', 'browser_device'] as const) {
      expect(BROWSER_TOOLS).toContain(t)
      expect(BROWSER_TOOL_DEFS[t].name).toBe(t)
    }
    expect(BROWSER_READ_TOOLS.has('browser_pdf')).toBe(true)
    expect(BROWSER_READ_TOOLS.has('browser_eval')).toBe(false)
    // the MCP tool cannot clear cookies (that is a command with an approval)
    expect(JSON.stringify(BROWSER_TOOL_DEFS.browser_cookies.inputSchema)).not.toContain('clear"')
  })

  it('eval returns the value as JSON data, cuts a big answer, and reports script errors', async () => {
    const b = new FakeBrowser()
    const r = await runBrowserTool(b, caller, 'browser_eval', { expression: 'document.title' })
    expect(r.isError).toBeFalsy()
    expect(r.data).toEqual({ value: 'Acme home', truncated: false })
    expect(text(r)).toBe('"Acme home"')
    const big = await runBrowserTool(b, caller, 'browser_eval', { expression: 'big' })
    expect(big.data).toMatchObject({ value: null, truncated: true })
    expect(text(big)).toContain('cut at')
    const bad = await runBrowserTool(b, caller, 'browser_eval', { expression: 'throw 1' })
    expect(bad.isError).toBe(true)
    expect(text(bad)).toContain('boom')
    expect((await runBrowserTool(b, caller, 'browser_eval', {})).isError).toBe(true)
  })

  it('every action waits while the founder has taken over; cookies list and pdf still work', async () => {
    const b = new FakeBrowser()
    b.over = true
    for (const [t, a] of [['browser_eval', { expression: 'document.title' }], ['browser_device', { name: 'iphone-15' }], ['browser_download', { url: 'https://acme.test/a.pdf' }], ['browser_cookies', { action: 'set', url: 'https://acme.test', name: 'a', value: 'b' }]] as const) {
      const r = await runBrowserTool(b, caller, t, a)
      expect(r.isError, t).toBe(true)
      expect(text(r)).toBe(TAKEOVER_MESSAGE)
    }
    expect((await runBrowserTool(b, caller, 'browser_cookies', { action: 'list' })).isError).toBeFalsy()
    expect((await runBrowserTool(b, caller, 'browser_pdf', {})).isError).toBeFalsy()
  })

  it('cookies: list hides values unless asked, set needs an http(s) url and a name', async () => {
    const b = new FakeBrowser()
    const x = b.extras as FakeExtras
    const hidden = await runBrowserTool(b, caller, 'browser_cookies', { action: 'list' })
    expect(text(hidden)).not.toContain('secret-session')
    expect(text(hidden)).toContain('sid (14 chars)')
    expect((hidden.data!.cookies as CookieView[])[0]).not.toHaveProperty('value')
    // §14: an agent asking for values still gets none; only the founder (in the window) does
    const asked = await runBrowserTool(b, caller, 'browser_cookies', { action: 'list', values: true })
    expect(text(asked)).not.toContain('secret-session')
    expect((asked.data!.cookies as CookieView[])[0]).not.toHaveProperty('value')
    const shown = await runBrowserTool(b, { ...caller, founder: true }, 'browser_cookies', { action: 'list', values: true })
    expect(text(shown)).toContain('sid=secret-session')
    expect((await runBrowserTool(b, caller, 'browser_cookies', { action: 'set', url: 'ftp://x', name: 'a', value: 'b' })).isError).toBe(true)
    expect((await runBrowserTool(b, caller, 'browser_cookies', { action: 'set', url: 'https://acme.test' })).isError).toBe(true)
    expect((await runBrowserTool(b, caller, 'browser_cookies', { action: 'clear' })).isError).toBe(true)
    expect(x.jar).toHaveLength(1)
    const set = await runBrowserTool(b, caller, 'browser_cookies', { action: 'set', url: 'https://acme.test', name: 'lang', value: 'es', expiresInS: 3600, httpOnly: true })
    expect(set.isError).toBeFalsy()
    expect(x.setCalls[0]).toMatchObject({ url: 'https://acme.test', name: 'lang', value: 'es', httpOnly: true })
    expect(x.setCalls[0]!.expirationDate).toBeGreaterThan(Date.now() / 1000)
  })

  it('pdf prints the page into the business artifacts', async () => {
    const b = new FakeBrowser()
    const x = b.extras as FakeExtras
    const r = await runBrowserTool(b, caller, 'browser_pdf', { name: 'report', landscape: true })
    expect(r.isError).toBeFalsy()
    expect(r.data).toMatchObject({ name: 'report.pdf', artifactId: 'art_1', path: '/art/co_acme/browser/report.pdf' })
    expect(x.saved[0]!.data.toString()).toBe('%PDF-1.7 page')
    expect(b.cdp.calls.find((c) => c.method === 'Page.printToPDF')?.params).toMatchObject({ landscape: true, printBackground: true })
  })

  it('pdf uses the browser\'s own printer when the host has one (CDP printToPDF is not served by Electron)', async () => {
    const b = new FakeBrowser()
    const x = b.extras as FakeExtras & { pdf?: BrowserExtras['pdf'] }
    const asked: unknown[] = []
    x.pdf = async (o) => (asked.push(o), Buffer.from('%PDF electron'))
    const r = await runBrowserTool(b, caller, 'browser_pdf', {})
    expect(r.isError).toBeFalsy()
    expect(asked).toEqual([{ landscape: false, background: true }])
    expect(x.saved[0]!.data.toString()).toBe('%PDF electron')
    expect(b.cdp.methods()).not.toContain('Page.printToPDF')
  })

  it('download: by url or a link ref into artifacts; blocked and runnable files are refused', async () => {
    const b = new FakeBrowser()
    const x = b.extras as FakeExtras
    const r = await runBrowserTool(b, caller, 'browser_download', { url: 'https://acme.test/files/q3.pdf' })
    expect(r.isError).toBeFalsy()
    expect(r.data).toMatchObject({ name: 'q3.pdf', artifactId: 'art_1', bytes: x.body.length })
    const ref = await refOf(b, 'Invoice')
    const byRef = await runBrowserTool(b, caller, 'browser_download', { ref })
    expect(byRef.data).toMatchObject({ name: 'invoice.pdf', url: 'https://acme.test/invoice.pdf' })
    expect((await runBrowserTool(b, caller, 'browser_download', { url: 'file:///etc/passwd' })).isError).toBe(true)
    expect((await runBrowserTool(b, caller, 'browser_download', { url: 'http://127.0.0.1:9/x' })).isError).toBe(true)
    const exe = await runBrowserTool(b, caller, 'browser_download', { url: 'https://acme.test/setup.pkg' })
    expect(exe.isError).toBe(true)
    expect(text(exe)).toContain('can run programs')
    // refused before anything is fetched
    expect(x.fetched).not.toContain('https://acme.test/setup.pkg')
    expect(x.saved.map((s) => s.name)).toEqual(['q3.pdf', 'invoice.pdf'])
  })

  it('upload: only into a file input, only files the business may give', async () => {
    const b = new FakeBrowser()
    const ref = await refOf(b, 'Choose file')
    const link = await refOf(b, 'Invoice')
    const ok = await runBrowserTool(b, caller, 'browser_upload', { ref, files: ['/art/a.png'] })
    expect(ok.isError).toBeFalsy()
    expect(b.cdp.calls.find((c) => c.method === 'DOM.setFileInputFiles')?.params).toEqual({ files: ['/art/a.png'], backendNodeId: 101 })
    expect(text(await runBrowserTool(b, caller, 'browser_upload', { ref, files: ['/Users/x/.ssh/id_rsa'] }))).toBe('hidden')
    const notInput = await runBrowserTool(b, caller, 'browser_upload', { ref: link, files: ['/art/a.png'] })
    expect(notInput.isError).toBe(true)
    expect(text(notInput)).toContain('not a file input')
  })

  it('device: presets and sizes emulate, reset clears, bad names say which exist', async () => {
    const b = new FakeBrowser()
    const r = await runBrowserTool(b, caller, 'browser_device', { name: 'iphone-15' })
    expect(r.isError).toBeFalsy()
    expect(b.cdp.calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride')?.params).toEqual({ width: 393, height: 852, deviceScaleFactor: 3, mobile: true })
    expect(b.cdp.calls.some((c) => c.method === 'Emulation.setUserAgentOverride' && String(c.params.userAgent).includes('iPhone'))).toBe(true)
    const reset = await runBrowserTool(b, caller, 'browser_device', { reset: true })
    expect(reset.isError).toBeFalsy()
    expect(b.cdp.methods()).toContain('Emulation.clearDeviceMetricsOverride')
    // the browser's own user agent is put back
    expect(b.cdp.calls.filter((c) => c.method === 'Emulation.setUserAgentOverride').pop()?.params).toEqual({ userAgent: 'Mozilla/5.0 Chrome' })
    const bad = await runBrowserTool(b, caller, 'browser_device', { name: 'nokia-3310' })
    expect(text(bad)).toContain('iphone-15')
  })

  it('a browser with no extras says so instead of failing oddly', async () => {
    const b = new FakeBrowser()
    b.extras = undefined
    const r = await runBrowserTool(b, caller, 'browser_pdf', {})
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('not available')
  })
})

describe('device presets', () => {
  it('merges explicit values over a preset and checks the ranges', () => {
    expect(deviceFrom({ name: 'iPhone SE' })).toMatchObject({ width: 375, height: 667, mobile: true })
    expect(deviceFrom({ name: 'ipad', width: 800 })).toMatchObject({ width: 800, height: DEVICES.ipad!.height })
    expect(deviceFrom({ width: 1000, height: 700 })).toEqual({ width: 1000, height: 700, scale: 1, mobile: false, userAgent: null })
    expect(deviceFrom({ reset: true })).toBeNull()
    expect(() => deviceFrom({ width: 10, height: 10 })).toThrow(/200 to 4000/)
    expect(() => deviceFrom({})).toThrow(/device name/)
  })
})

describe('artifacts made by commands, and what may be uploaded', () => {
  const sink = (companies: Record<string, string>) => {
    const indexed: [string, string][] = []
    return {
      indexed,
      sink: {
        root: path.join(tmp, 'artifacts'),
        companyOf: (_k: 'session' | 'run', id: string) => companies[id],
        index: (abs: string, companyId: string) => (indexed.push([abs, companyId]), { id: `art_${indexed.length}` } as never)
      }
    }
  }

  it('goes in the caller\'s chat or run folder when it is that business\'s, else the business\'s own folder', () => {
    const { sink: s, indexed } = sink({ s_a: 'co_acme', r_b: 'co_beta' })
    expect(ownerFolder(s, 'co_acme', ownerOfScope('pane:s_a'))).toBe('s_a')
    expect(ownerFolder(s, 'co_acme', ownerOfScope('run:r_b'))).toBe('co_acme')
    expect(ownerFolder(s, 'co_acme', ownerOfScope('task:task_1'))).toBe('co_acme')
    const a = saveArtifact(s, { companyId: 'co_acme', folder: 's_a', sub: 'browser', name: '../../evil.pdf', data: Buffer.from('x') })
    expect(a.path).toBe(path.join(tmp, 'artifacts', 's_a', 'browser', 'evil.pdf'))
    expect(fs.statSync(a.path).mode & 0o777).toBe(0o600)
    const b = saveArtifact(s, { companyId: 'co_acme', folder: 's_a', sub: 'browser', name: 'evil.pdf', data: Buffer.from('y') })
    expect(path.basename(b.path)).toBe('evil (2).pdf')
    expect(indexed).toEqual([[a.path, 'co_acme'], [b.path, 'co_acme']])
    expect(() => saveArtifact(s, { companyId: 'co_acme', folder: '../x', name: 'a', data: Buffer.from('') })).toThrow()
  })

  it('upload: inside the business\'s roots only, never hidden files, keys or another business\'s artifact', () => {
    const root = path.join(tmp, 'proj')
    fs.mkdirSync(path.join(root, '.ssh'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
    for (const f of ['docs/logo.png', '.ssh/id_rsa', 'docs/.env', 'docs/server.pem', 'docs/other.png']) fs.writeFileSync(path.join(root, f), 'x')
    const outside = path.join(tmp, 'outside.png')
    fs.writeFileSync(outside, 'x')
    const roots = [root]
    expect(uploadRefusal(path.join(root, 'docs/logo.png'), roots)).toBeNull()
    expect(uploadRefusal('docs/logo.png', roots)).toMatch(/absolute/)
    expect(uploadRefusal(path.join(root, '.ssh/id_rsa'), roots)).toMatch(/hidden/)
    expect(uploadRefusal(path.join(root, 'docs/.env'), roots)).toMatch(/hidden/)
    expect(uploadRefusal(path.join(root, 'docs/server.pem'), roots)).toMatch(/key/)
    expect(uploadRefusal(outside, roots)).toMatch(/outside/)
    expect(uploadRefusal(path.join(root, 'docs'), roots)).toMatch(/not a file/)
    expect(uploadRefusal(path.join(root, 'nope.png'), roots)).toMatch(/does not exist/)
    // a symlink out of the root is followed and refused
    fs.symlinkSync(outside, path.join(root, 'docs/link.png'))
    expect(uploadRefusal(path.join(root, 'docs/link.png'), roots)).toMatch(/outside/)
    expect(uploadRefusal(path.join(root, 'docs/other.png'), roots, () => false)).toMatch(/another business/)
  })
})

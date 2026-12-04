/**
 * BROWSER.md §3: the principia-browser tools, run in main against ONE company's browser. The caller's company is
 * decided by its token before this runs (service.ts); nothing here can name another company. No Electron import.
 */
import { addressToUrl, BROWSER_READ_TOOLS, type BrowserNavAction, type BrowserTabView, type BrowserTool, type BrowserToolResult } from '../../shared/browser'
import { BrowserError, type CdpDriver } from './driver'
import { SNAPSHOT_INLINE_MAX } from './snapshot'
import { isExecutableName, safeDownloadName, type UrlVerdict } from './policy'
import { deviceFrom } from './devices'

export interface ShotResult {
  /** where the PNG was saved (the company's folder) */
  path: string
  /** what the agent sees: a JPEG at CSS-pixel size */
  jpegBase64: string
}

/** One company's browser, as the tools see it (host.ts implements it; tests fake it). */
export interface CompanyBrowser {
  takeover(): boolean
  /** the active tab's driver, creating the first tab when there is none */
  driver(): Promise<{ tabId: string; driver: CdpDriver }>
  openTab(url?: string): Promise<string>
  selectTab(tabId: string): void
  closeTab(tabId: string): void
  tabs(): BrowserTabView[]
  activeTabId(): string | null
  nav(action: BrowserNavAction): Promise<void>
  checkUrl(url: string): UrlVerdict
  screenshot(o: { box?: { x: number; y: number; width: number; height: number } | null; fullPage?: boolean; agent: string }): Promise<ShotResult>
  /** writes a big snapshot next to the screenshots; returns its path */
  writeSnapshot(text: string): string
  /** completed downloads the agent has not been told about yet */
  takeDownloadNotes(): string[]
  /** CLI-FIRST.md §12.5: cookies, artifacts, fetch and upload checks (absent: those ops are not available here) */
  extras?: BrowserExtras
}

/** One cookie of the business's browser profile (value only when asked for). */
export interface CookieView {
  name: string
  value?: string
  valueLength: number
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  sameSite: string | null
  /** ISO time, or null for a session cookie */
  expires: string | null
}
export interface CookieSet {
  url: string
  name: string
  value: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  /** seconds since the epoch */
  expirationDate?: number
}

export interface BrowserExtras {
  /** the business's whole browser profile (every chat of it shares cookies) */
  cookies: {
    list(filter: { url?: string; domain?: string }): Promise<CookieView[]>
    set(c: CookieSet): Promise<void>
    /** removes the matching cookies (none named: all of them); returns how many */
    clear(filter: { url?: string; domain?: string }): Promise<number>
  }
  /** saves a file into the business's artifacts (under this chat's or run's folder, else the business's) */
  saveArtifact(name: string, data: Buffer): { path: string; id: string | null }
  /** GET with the business's cookies, at most maxBytes */
  fetch(url: string, maxBytes: number): Promise<{ data: Buffer; name: string | null; mime: string | null; finalUrl: string }>
  /** null: this file may be put into a page; otherwise why not */
  uploadRefusal(file: string): string | null
  /** the active tab printed to PDF by the browser itself (Electron's printToPDF: CDP's Page.printToPDF is not served) */
  pdf?(o: { landscape?: boolean; background?: boolean }): Promise<Buffer>
}

/** A download through `browser_download` is capped here (the panel's own downloads have their own cap). */
export const FETCH_MAX_BYTES = 100 * 1024 * 1024
/** browser_eval's answer is cut here. */
export const EVAL_MAX_CHARS = 32 * 1024

export interface Caller {
  agent: string
  sessionKey: string
  /** §14: the founder (the command layer said so). Only the founder ever gets a cookie's value. */
  founder?: boolean
  activity(doing: string): void
}

const ok = (text: string): BrowserToolResult => ({ content: [{ type: 'text', text }] })
const fail = (text: string): BrowserToolResult => ({ content: [{ type: 'text', text }], isError: true })

export const TAKEOVER_MESSAGE =
  'The founder has taken over the browser and is using it now. Your clicks and typing are paused until they hand it back. Do not end your turn: call browser_wait {for: "time", seconds: 30}, which returns as soon as they hand it back, then try again. Or ask them what they need. browser_snapshot and browser_screenshot still work.'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const quote = (s: string): string => `“${s.length > 40 ? `${s.slice(0, 39)}…` : s}”`

/** Inline when small; otherwise the start of it plus the file with all of it. */
export function snapshotBlock(b: CompanyBrowser, text: string, max = SNAPSHOT_INLINE_MAX): string {
  if (text.length <= max) return text
  const path = b.writeSnapshot(text)
  const cut = text.lastIndexOf('\n', max)
  return `${text.slice(0, cut > 0 ? cut : max)}\n- … (${text.split('\n').length} lines in all) The full snapshot is in ${path}: read it with your file tools.`
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

export async function runBrowserTool(b: CompanyBrowser, caller: Caller, tool: BrowserTool, rawArgs: unknown): Promise<BrowserToolResult> {
  const a = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<string, unknown>
  const listOnly = (tool === 'browser_tabs' || tool === 'browser_cookies') && (!a.action || a.action === 'list')
  const waitOnly = tool === 'browser_wait' && a.for === 'time'
  if (b.takeover() && !BROWSER_READ_TOOLS.has(tool) && !listOnly && !waitOnly) return fail(TAKEOVER_MESSAGE)
  // while the founder drives, a timed wait ends as soon as they hand the browser back
  if (waitOnly && b.takeover()) {
    const ms = Math.min(60, Math.max(1, num(a.seconds) ?? 10)) * 1000
    caller.activity('Waiting for the founder to hand the browser back')
    const end = Date.now() + ms
    while (b.takeover() && Date.now() < end) await new Promise((r) => setTimeout(r, 250))
    return b.takeover()
      ? ok(`The founder is still using the browser after ${Math.round(ms / 1000)} s. Wait again (browser_wait {for: "time", seconds: 30}) or ask them what they need.`)
      : ok('The founder handed the browser back. Take a fresh browser_snapshot: the page may have changed.')
  }
  try {
    const r = await run(b, caller, tool, a)
    const notes = b.takeDownloadNotes()
    if (notes.length && r.content[0]?.type === 'text') r.content[0] = { type: 'text', text: `${r.content[0].text}\n\n${notes.join('\n')}` }
    return r
  } catch (e) {
    if (e instanceof BrowserError) return fail(e.message)
    return fail(`The browser could not do that: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
  }
}

async function after(b: CompanyBrowser, d: CdpDriver, head: string): Promise<BrowserToolResult> {
  await d.settleAfterAction()
  const s = await d.snapshot()
  return ok(`${head}\n\n${snapshotBlock(b, s.text, 8_000)}`)
}

async function run(b: CompanyBrowser, caller: Caller, tool: BrowserTool, a: Record<string, unknown>): Promise<BrowserToolResult> {
  switch (tool) {
    case 'browser_navigate': {
      const raw = str(a.url).trim()
      if (!raw) return fail('Give a url.')
      const v = b.checkUrl(addressToUrl(raw))
      if (!v.ok) return fail(v.reason)
      caller.activity(`Opening ${hostOf(v.url)}`)
      if (a.newTab === true) await b.openTab(v.url)
      const { driver } = await b.driver()
      if (a.newTab !== true) await driver.navigate(v.url)
      const s = await driver.snapshot()
      return ok(`Opened ${v.url}\n\n${snapshotBlock(b, s.text)}`)
    }
    case 'browser_snapshot': {
      caller.activity('Reading the page')
      const { driver } = await b.driver()
      const s = await driver.snapshot({ full: a.full === true })
      return ok(snapshotBlock(b, s.text))
    }
    case 'browser_click': {
      const { driver } = await b.driver()
      const t = driver.target(str(a.ref))
      const label = str(a.element) || t.name || t.role
      caller.activity(`Clicking ${quote(label)}`)
      const button = a.button === 'right' || a.button === 'middle' ? a.button : 'left'
      await driver.click(str(a.ref), { double: a.double === true, button })
      return after(b, driver, `Clicked ${t.role}${t.name ? ` "${t.name}"` : ''} (${str(a.ref)}).`)
    }
    case 'browser_hover': {
      const { driver } = await b.driver()
      const t = driver.target(str(a.ref))
      caller.activity(`Pointing at ${quote(str(a.element) || t.name || t.role)}`)
      await driver.hover(str(a.ref))
      return ok(`Hovering ${t.role}${t.name ? ` "${t.name}"` : ''} (${str(a.ref)}).`)
    }
    case 'browser_type': {
      const { driver } = await b.driver()
      const t = driver.target(str(a.ref))
      caller.activity(`Typing into ${quote(str(a.element) || t.name || t.role)}`)
      const text = typeof a.text === 'string' ? a.text : String(a.text ?? '')
      await driver.type(str(a.ref), text, { append: a.append === true, submit: a.submit === true })
      const head = `Typed ${text.length} character${text.length === 1 ? '' : 's'} into ${t.role}${t.name ? ` "${t.name}"` : ''} (${str(a.ref)})${a.submit === true ? ' and pressed Enter' : ''}.`
      return a.submit === true ? after(b, driver, head) : ok(head)
    }
    case 'browser_press': {
      const key = str(a.key).trim()
      caller.activity(`Pressing ${key}`)
      const { driver } = await b.driver()
      await driver.key(key)
      return after(b, driver, `Pressed ${key}.`)
    }
    case 'browser_select': {
      const { driver } = await b.driver()
      const t = driver.target(str(a.ref))
      const values = Array.isArray(a.values) ? a.values.map(String) : typeof a.values === 'string' ? [a.values] : []
      if (!values.length) return fail('Give values to select.')
      caller.activity(`Choosing ${quote(values.join(', '))} in ${quote(str(a.element) || t.name || 'a list')}`)
      const picked = await driver.select(str(a.ref), values)
      return ok(`Selected ${picked.map((p) => `"${p}"`).join(', ')} in ${t.role}${t.name ? ` "${t.name}"` : ''} (${str(a.ref)}).`)
    }
    case 'browser_scroll': {
      caller.activity('Scrolling')
      const { driver } = await b.driver()
      await driver.scroll({ ref: str(a.ref) || undefined, direction: a.direction === 'up' ? 'up' : 'down', pages: num(a.pages) })
      return ok(a.ref ? `Scrolled ${str(a.ref)} into view.` : `Scrolled ${a.direction === 'up' ? 'up' : 'down'}.`)
    }
    case 'browser_screenshot': {
      caller.activity('Taking a screenshot')
      const { driver } = await b.driver()
      const box = str(a.ref) ? (await driver.point(str(a.ref))).box : null
      const shot = await b.screenshot({ box, fullPage: a.fullPage === true, agent: caller.agent })
      return { content: [{ type: 'text', text: `Screenshot saved to ${shot.path} (the founder sees it in the browser panel).` }, { type: 'image', data: shot.jpegBase64, mimeType: 'image/jpeg' }] }
    }
    case 'browser_back':
    case 'browser_forward':
    case 'browser_reload': {
      const action = tool === 'browser_back' ? 'back' : tool === 'browser_forward' ? 'forward' : 'reload'
      caller.activity(action === 'back' ? 'Going back' : action === 'forward' ? 'Going forward' : 'Reloading')
      const { driver } = await b.driver()
      await b.nav(action)
      await driver.waitForLoad(15_000)
      const s = await driver.snapshot()
      return ok(`${action === 'reload' ? 'Reloaded' : action === 'back' ? 'Went back' : 'Went forward'}.\n\n${snapshotBlock(b, s.text, 8_000)}`)
    }
    case 'browser_tabs': {
      const action = str(a.action) || 'list'
      if (action === 'new') {
        const url = str(a.url).trim()
        let target: string | undefined
        if (url) {
          const v = b.checkUrl(addressToUrl(url))
          if (!v.ok) return fail(v.reason)
          target = v.url
        }
        caller.activity('Opening a new tab')
        await b.openTab(target)
      } else if (action === 'select' || action === 'close') {
        const id = str(a.tabId)
        if (!b.tabs().some((t) => t.id === id)) return fail(`No tab ${id || '(none given)'}. browser_tabs {action: "list"} shows them.`)
        caller.activity(action === 'select' ? 'Switching tabs' : 'Closing a tab')
        if (action === 'select') b.selectTab(id)
        else b.closeTab(id)
      } else if (action !== 'list') return fail('action is list, new, select or close.')
      const tabs = b.tabs()
      const active = b.activeTabId()
      return ok(tabs.length ? tabs.map((t) => `${t.id === active ? '*' : '-'} ${t.id}: ${t.title || '(untitled)'} ${t.url}`).join('\n') : 'No tabs open. browser_navigate opens one.')
    }
    case 'browser_console': {
      const { driver } = await b.driver()
      const level = a.level === 'error' || a.level === 'warning' ? a.level : 'all'
      return ok(driver.consoleText(level, num(a.limit) ?? 50))
    }
    case 'browser_network': {
      const { driver } = await b.driver()
      return ok(driver.networkText({ failed: a.failed === true, filter: str(a.filter) || undefined, limit: num(a.limit) }))
    }
    case 'browser_eval': {
      const expression = str(a.expression).trim()
      if (!expression) return fail('Give an expression.')
      caller.activity('Reading the page with a script')
      const { driver } = await b.driver()
      const value = await driver.evaluate<unknown>(expression)
      let text = value === undefined ? 'undefined' : JSON.stringify(value, null, 2) ?? String(value)
      const truncated = text.length > EVAL_MAX_CHARS
      if (truncated) text = `${text.slice(0, EVAL_MAX_CHARS)}\n… (cut at ${EVAL_MAX_CHARS} characters: ask for less)`
      return { content: [{ type: 'text', text }], data: { value: truncated ? null : (value ?? null), truncated } }
    }
    case 'browser_upload': {
      const x = need(b)
      const files = Array.isArray(a.files) ? a.files.map(String) : typeof a.files === 'string' ? a.files.split(',').map((f) => f.trim()).filter(Boolean) : []
      if (!files.length) return fail('Give files to upload.')
      if (files.length > 20) return fail('At most 20 files at once.')
      for (const f of files) {
        const why = x.uploadRefusal(f)
        if (why) return fail(why)
      }
      const { driver } = await b.driver()
      const t = driver.target(str(a.ref))
      caller.activity(`Attaching ${files.length} file${files.length === 1 ? '' : 's'} to ${quote(str(a.element) || t.name || 'a file input')}`)
      await driver.setFiles(str(a.ref), files)
      const r = await after(b, driver, `Attached ${files.length} file${files.length === 1 ? '' : 's'} to ${t.role}${t.name ? ` "${t.name}"` : ''} (${str(a.ref)}).`)
      return { ...r, data: { files } }
    }
    case 'browser_download': {
      const x = need(b)
      let raw = str(a.url).trim()
      if (!raw && str(a.ref)) {
        const { driver } = await b.driver()
        raw = await driver.linkOf(str(a.ref))
      }
      if (!raw) return fail('Give a url or the ref of a link.')
      const v = b.checkUrl(addressToUrl(raw))
      if (!v.ok) return fail(v.reason)
      if (!/^https?:/i.test(v.url)) return fail('Only http and https files can be downloaded.')
      const asked = safeDownloadName(str(a.name).trim() || nameFromUrl(v.url) || 'download')
      if (isExecutableName(asked)) return fail(`${asked} can run programs on the Mac: download it in the browser panel, where the founder says yes to it.`)
      caller.activity(`Downloading from ${hostOf(v.url)}`)
      const got = await x.fetch(v.url, FETCH_MAX_BYTES)
      const after2 = b.checkUrl(got.finalUrl)
      if (!after2.ok) return fail(after2.reason)
      const name = safeDownloadName(str(a.name).trim() || got.name || nameFromUrl(got.finalUrl) || 'download')
      if (isExecutableName(name)) return fail(`${name} can run programs on the Mac: download it in the browser panel, where the founder says yes to it.`)
      const saved = x.saveArtifact(name, got.data)
      return { content: [{ type: 'text', text: `Downloaded ${name} (${sizeOf(got.data.length)}) into the business's artifacts: ${saved.path}` }], data: { name, bytes: got.data.length, path: saved.path, artifactId: saved.id, mime: got.mime, url: got.finalUrl } }
    }
    case 'browser_cookies': {
      const x = need(b)
      const action = str(a.action) || 'list'
      if (action === 'list') {
        const url = str(a.url).trim()
        if (url && !b.checkUrl(addressToUrl(url)).ok) return fail('Give an http(s) url.')
        const all = await x.cookies.list({ ...(url ? { url: addressToUrl(url) } : {}), ...(str(a.domain) ? { domain: str(a.domain) } : {}) })
        // §14: values only for the founder; an agent (MCP or CLI) gets names, domains and sizes whatever it asks
        const cookies = a.values === true && caller.founder === true ? all : all.map(({ value: _v, ...rest }) => rest)
        const text = cookies.length
          ? cookies.slice(0, 200).map((c) => `${c.domain}${c.path} ${c.name}${'value' in c ? `=${c.value}` : ` (${c.valueLength} chars)`}${c.secure ? ' secure' : ''}${c.httpOnly ? ' httpOnly' : ''}${c.expires ? ` until ${c.expires}` : ' session'}`).join('\n')
          : 'No cookies.'
        return { content: [{ type: 'text', text }], data: { cookies: cookies.slice(0, 500), total: cookies.length } }
      }
      if (action !== 'set') return fail('action is list or set (clearing is the founder\'s: principia browser cookies clear).')
      const url = str(a.url).trim()
      const v = url ? b.checkUrl(addressToUrl(url)) : null
      if (!v || !v.ok || !/^https?:/i.test(v.url)) return fail('Give the http(s) url the cookie belongs to.')
      const name = str(a.name).trim()
      if (!name) return fail('Give the cookie\'s name.')
      const ttl = num(a.expiresInS)
      caller.activity(`Setting a cookie for ${hostOf(v.url)}`)
      await x.cookies.set({
        url: v.url,
        name,
        value: typeof a.value === 'string' ? a.value : String(a.value ?? ''),
        ...(str(a.domain) ? { domain: str(a.domain) } : {}),
        ...(str(a.path) ? { path: str(a.path) } : {}),
        ...(a.secure === true ? { secure: true } : {}),
        ...(a.httpOnly === true ? { httpOnly: true } : {}),
        ...(ttl && ttl > 0 ? { expirationDate: Math.floor(Date.now() / 1000 + ttl) } : {})
      })
      return { content: [{ type: 'text', text: `Set cookie ${name} for ${hostOf(v.url)}.` }], data: { set: name, url: v.url } }
    }
    case 'browser_pdf': {
      const x = need(b)
      caller.activity('Printing the page to PDF')
      const o = { landscape: a.landscape === true, background: a.background !== false }
      const pdf = x.pdf ? await x.pdf(o) : await (await b.driver()).driver.pdf(o)
      const base = str(a.name).trim() || `page-${new Date().toISOString().replace(/[:.]/g, '-')}`
      const name = safeDownloadName(/\.pdf$/i.test(base) ? base : `${base}.pdf`)
      const saved = x.saveArtifact(name, pdf)
      return { content: [{ type: 'text', text: `Saved the page as ${name} (${sizeOf(pdf.length)}) in the business's artifacts: ${saved.path}` }], data: { name, bytes: pdf.length, path: saved.path, artifactId: saved.id } }
    }
    case 'browser_device': {
      let d: ReturnType<typeof deviceFrom>
      try {
        d = deviceFrom({ name: str(a.name) || undefined, width: num(a.width), height: num(a.height), scale: num(a.scale), mobile: typeof a.mobile === 'boolean' ? a.mobile : undefined, reset: a.reset === true })
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e))
      }
      caller.activity(d ? `Looking at the page as ${str(a.name) || `${d.width}×${d.height}`}` : 'Back to the normal page size')
      const { driver } = await b.driver()
      await driver.emulate(d)
      await driver.settleAfterAction()
      return { content: [{ type: 'text', text: d ? `This tab now looks like ${str(a.name) || 'that device'}: ${d.width}×${d.height} at ${d.scale}x${d.mobile ? ', mobile, touch' : ''}. Reload if the page sized itself already.` : 'This tab is back to normal.' }], data: { device: d } }
    }
    case 'browser_wait': {
      const kind = a.for === 'selector' || a.for === 'text' || a.for === 'time' ? a.for : 'load'
      caller.activity(kind === 'time' ? 'Waiting' : `Waiting for ${kind === 'load' ? 'the page' : quote(str(a.selector) || str(a.text))}`)
      const { driver } = await b.driver()
      return ok(await driver.waitFor({ for: kind, selector: str(a.selector) || undefined, text: str(a.text) || undefined, gone: a.gone === true, seconds: num(a.seconds) }))
    }
  }
}

function need(b: CompanyBrowser): BrowserExtras {
  if (!b.extras) throw new BrowserError('That is not available in this browser.')
  return b.extras
}

function nameFromUrl(u: string): string | null {
  try {
    const last = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() ?? '')
    return last || null
  } catch {
    return null
  }
}

function sizeOf(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`
}

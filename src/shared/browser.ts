/**
 * docs/BROWSER.md: the company browser. One embedded browser per company (its own cookies and storage), shown in a
 * panel on the right, driven by agents through the principia-browser MCP server and by the founder directly. Its tabs
 * belong to one chat or task each (a BrowserScope): an agent only sees and drives its own chat's tabs.
 * Shared by main, the renderer and the MCP bridge: types, IPC channels, events and the tool definitions.
 */
import type { Id } from './types'

export const BROWSER_SERVER_NAME = 'principia-browser'

/**
 * Whose tabs: one chat (pane:<session id>), one board task (task:<task id>, the same across its wakes), one run with
 * no task (run:<run id>), or the founder's own tabs, opened from a page that is no chat or task.
 */
export type BrowserScope = string
export const FOUNDER_SCOPE: BrowserScope = 'founder'
export const paneScope = (sessionId: string): BrowserScope => `pane:${sessionId}`
export const taskScope = (taskId: string): BrowserScope => `task:${taskId}`
export const runScope = (runId: string): BrowserScope => `run:${runId}`
/** A Forum conversation or channel: every reply run in it shares these tabs, and its page shows them. */
export const chatScope = (channelId: string): BrowserScope => `chat:${channelId}`
export const BROWSER_SCOPE_RE = /^(founder|(pane|task|run|chat):[A-Za-z0-9_.-]{1,120})$/
/**
 * Whose tabs a run's agent gets. A task and a conversation outlive their runs, so their tabs do too: the next wake or
 * reply finds them, and the founder finds them beside that task or conversation. Only a run that belongs to neither
 * has tabs of its own.
 */
export const scopeForRun = (o: { taskId?: string | null; channelId?: string | null; runId: string }): BrowserScope => (o.taskId ? taskScope(o.taskId) : o.channelId ? chatScope(o.channelId) : runScope(o.runId))
/** The renderer's key for one scope's state. */
export const browserStateKey = (companyId: Id, scope: BrowserScope): string => `${companyId}|${scope}`

export interface BrowserTabView {
  id: string
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

/** What an agent is doing in the browser right now (cleared a few seconds after its last call). */
export interface BrowserActivity {
  /** "Claude", "Codex", "Ana (Sales)" */
  agent: string
  /** plain words: "Opening example.com", "Clicking “Sign in”" */
  doing: string
  at: string
  /** the chat or task browsing (its BrowserScope): the panel opens by itself only beside that chat or task */
  sessionKey: string
}

export interface BrowserShot {
  id: string
  path: string
  at: string
  agent: string | null
  /** a small JPEG data URL for the gallery strip */
  thumb: string
  url: string
}

export interface BrowserDownload {
  id: string
  name: string
  path: string
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted' | 'waiting'
  bytes: number
  note?: string
}

/** One chat's or task's view of its company's browser: its own tabs, takeover, activity and screenshots. */
export interface BrowserState {
  companyId: Id
  scope: BrowserScope
  tabs: BrowserTabView[]
  activeTabId: string | null
  /** the founder is driving: agent actions wait until they hand back */
  takeover: boolean
  activity: BrowserActivity | null
  shots: BrowserShot[]
  downloads: BrowserDownload[]
}

export type BrowserNavAction = 'back' | 'forward' | 'reload' | 'stop'
export interface BrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

/** A chat or task of a company with tabs open: lets the founder reach tabs that are not beside the page on screen. */
export interface BrowserOpenScope {
  scope: BrowserScope
  /** whose tabs: "PR-92", a conversation's title, "A chat" */
  label: string
  /** the title of its active tab */
  title: string
  tabs: number
}

type V = void
export interface BrowserInvokeMap {
  'browser:state': [{ companyId: Id; scope: BrowserScope }, BrowserState]
  /** every chat or task of the company with tabs open, used last first */
  'browser:scopes': [{ companyId: Id }, BrowserOpenScope[]]
  /** where the live view of this scope sits in the window (CSS pixels); null hides it */
  'browser:bounds': [{ companyId: Id; scope: BrowserScope; bounds: BrowserBounds | null }, V]
  'browser:navigate': [{ companyId: Id; scope: BrowserScope; url: string }, BrowserState]
  'browser:nav': [{ companyId: Id; scope: BrowserScope; action: BrowserNavAction }, BrowserState]
  'browser:tab': [{ companyId: Id; scope: BrowserScope; op: 'new' | 'close' | 'select'; tabId?: string; url?: string }, BrowserState]
  'browser:takeover': [{ companyId: Id; scope: BrowserScope; on: boolean }, BrowserState]
  'browser:openShot': [{ companyId: Id; id: string }, V]
  /** forget the company's cookies, storage and cache, and close all its tabs (every chat's) */
  'browser:clear': [{ companyId: Id; scope: BrowserScope }, BrowserState]
}
export const BROWSER_CHANNELS = [
  'browser:state',
  'browser:scopes',
  'browser:bounds',
  'browser:navigate',
  'browser:nav',
  'browser:tab',
  'browser:takeover',
  'browser:openShot',
  'browser:clear'
] as const satisfies readonly (keyof BrowserInvokeMap)[]
export interface BrowserEventMap {
  'browser:changed': BrowserState
}
export const BROWSER_EVENTS = ['browser:changed'] as const satisfies readonly (keyof BrowserEventMap)[]

/** What the address bar turns typed text into: a URL as typed, a bare host (example.com) as https, else a search. */
export function addressToUrl(input: string): string {
  const t = input.trim()
  if (!t) return 'about:blank'
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z0-9.-]+:\d+/i.test(t)) return t
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(t)) return `http://${t}`
  if (!/\s/.test(t) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(t)) return `https://${t}`
  return `https://duckduckgo.com/?q=${encodeURIComponent(t)}`
}

// ---------- the MCP tools ----------

export interface BrowserToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, boolean>
}

const ref = { type: 'string', description: 'The element ref from the last browser_snapshot, like e12' }
const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({ type: 'object', properties, required, additionalProperties: false })

export const BROWSER_TOOL_DEFS = {
  browser_navigate: {
    name: 'browser_navigate',
    description: "Open a URL in this chat's tabs of the company browser (the founder sees it beside this chat). Returns the page snapshot with element refs.",
    inputSchema: obj({ url: { type: 'string', description: 'http(s) URL, or a bare host like example.com' }, newTab: { type: 'boolean', description: 'open in a new tab' } }, ['url'])
  },
  browser_snapshot: {
    name: 'browser_snapshot',
    description:
      'The page as an accessibility outline: interactive elements first, each with a ref (e12) to pass to browser_click / browser_type. Large pages are written to a file and the path returned. Prefer this to screenshots.',
    inputSchema: obj({ full: { type: 'boolean', description: 'include all text (default: compact)' } }),
    annotations: { readOnlyHint: true }
  },
  browser_click: {
    name: 'browser_click',
    description: 'Click an element by ref. Returns the new snapshot.',
    inputSchema: obj({ ref, element: { type: 'string', description: 'what you are clicking, in plain words (shown to the founder)' }, double: { type: 'boolean' }, button: { type: 'string', enum: ['left', 'right', 'middle'] } }, ['ref'])
  },
  browser_hover: {
    name: 'browser_hover',
    description: 'Move the mouse over an element by ref.',
    inputSchema: obj({ ref, element: { type: 'string' } }, ['ref'])
  },
  browser_type: {
    name: 'browser_type',
    description: 'Type text into an input by ref (replaces what is there unless append is true). submit: press Enter after.',
    inputSchema: obj({ ref, text: { type: 'string' }, element: { type: 'string' }, submit: { type: 'boolean' }, append: { type: 'boolean' } }, ['ref', 'text'])
  },
  browser_press: {
    name: 'browser_press',
    description: 'Press a key in the page: Enter, Tab, Escape, ArrowDown, Backspace, a letter, or a chord like Control+a / Meta+a.',
    inputSchema: obj({ key: { type: 'string' } }, ['key'])
  },
  browser_select: {
    name: 'browser_select',
    description: 'Choose option(s) in a <select> by ref, by value or visible label.',
    inputSchema: obj({ ref, values: { type: 'array', items: { type: 'string' } }, element: { type: 'string' } }, ['ref', 'values'])
  },
  browser_scroll: {
    name: 'browser_scroll',
    description: 'Scroll the page (or the element by ref into view).',
    inputSchema: obj({ ref: { type: 'string' }, direction: { type: 'string', enum: ['down', 'up'] }, pages: { type: 'number' } })
  },
  browser_screenshot: {
    name: 'browser_screenshot',
    description: 'A picture of the visible page (or one element by ref). Saved in the company folder and shown to the founder.',
    inputSchema: obj({ ref: { type: 'string' }, fullPage: { type: 'boolean' } }),
    annotations: { readOnlyHint: true }
  },
  browser_back: { name: 'browser_back', description: 'Go back.', inputSchema: obj({}) },
  browser_forward: { name: 'browser_forward', description: 'Go forward.', inputSchema: obj({}) },
  browser_reload: { name: 'browser_reload', description: 'Reload the page.', inputSchema: obj({}) },
  browser_tabs: {
    name: 'browser_tabs',
    description: "List, open, select or close this chat's tabs (other chats and tasks have their own). Pages that open a new window get a new tab here.",
    inputSchema: obj({ action: { type: 'string', enum: ['list', 'new', 'select', 'close'] }, tabId: { type: 'string' }, url: { type: 'string' } })
  },
  browser_console: {
    name: 'browser_console',
    description: 'Recent console messages and page errors of the current tab.',
    inputSchema: obj({ level: { type: 'string', enum: ['all', 'error', 'warning'] }, limit: { type: 'number' } }),
    annotations: { readOnlyHint: true }
  },
  browser_network: {
    name: 'browser_network',
    description: 'Recent network requests of the current tab (method, status, type, url). failed: only failures and 4xx/5xx.',
    inputSchema: obj({ failed: { type: 'boolean' }, filter: { type: 'string', description: 'substring of the url' }, limit: { type: 'number' } }),
    annotations: { readOnlyHint: true }
  },
  browser_wait: {
    name: 'browser_wait',
    description: 'Wait for the page to load, for a CSS selector or some text to appear (or disappear with gone: true), or for a number of seconds.',
    inputSchema: obj({ for: { type: 'string', enum: ['load', 'selector', 'text', 'time'] }, selector: { type: 'string' }, text: { type: 'string' }, gone: { type: 'boolean' }, seconds: { type: 'number' } })
  },
  // CLI-FIRST.md §12.5: the extras (also `principia browser eval|upload|download|cookies|pdf|device`)
  browser_eval: {
    name: 'browser_eval',
    description: 'Run a JavaScript expression in the current page and get its value back as JSON (awaits a promise). For reading what the outline does not show; prefer browser_snapshot to find things.',
    inputSchema: obj({ expression: { type: 'string', description: 'e.g. document.title, or [...document.querySelectorAll("h2")].map(e => e.textContent)' } }, ['expression'])
  },
  browser_upload: {
    name: 'browser_upload',
    description: "Put files into a file input by ref (an <input type=file>). Files come from this business's artifacts, its folder or its projects; never keys or dotfiles.",
    inputSchema: obj({ ref, files: { type: 'array', items: { type: 'string' }, description: 'absolute paths' }, element: { type: 'string' } }, ['ref', 'files'])
  },
  browser_download: {
    name: 'browser_download',
    description: "Download a file (a url, or the link / image at a ref) with this business's browser cookies, into the business's artifacts. Returns where it went.",
    inputSchema: obj({ url: { type: 'string' }, ref: { type: 'string', description: 'a link or image ref from the snapshot' }, name: { type: 'string', description: 'file name to save as' } })
  },
  browser_cookies: {
    name: 'browser_cookies',
    description: "This business's browser cookies: list them (names, domains and sizes: a cookie's value is a sign-in and only the founder sees values), or set one. Clearing is the founder's (principia browser cookies clear).",
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'set'] },
      url: { type: 'string', description: 'list: cookies sent to this url; set: the url the cookie belongs to' },
      domain: { type: 'string' },
      name: { type: 'string' },
      value: { type: 'string' },
      path: { type: 'string' },
      secure: { type: 'boolean' },
      httpOnly: { type: 'boolean' },
      expiresInS: { type: 'number', description: 'set: seconds until it expires (default: a session cookie)' },
      values: { type: 'boolean', description: 'list: the founder only (an agent never gets values)' }
    })
  },
  browser_pdf: {
    name: 'browser_pdf',
    description: "Print the current page to a PDF in the business's artifacts.",
    inputSchema: obj({ landscape: { type: 'boolean' }, background: { type: 'boolean', description: 'print backgrounds (default true)' }, name: { type: 'string' } }),
    annotations: { readOnlyHint: true }
  },
  browser_device: {
    name: 'browser_device',
    description: 'Make the current tab look like a device: a preset (iphone-15, iphone-se, pixel-8, ipad, ipad-landscape, desktop) or width/height/scale/mobile. reset: back to normal.',
    inputSchema: obj({ name: { type: 'string' }, width: { type: 'number' }, height: { type: 'number' }, scale: { type: 'number' }, mobile: { type: 'boolean' }, reset: { type: 'boolean' } })
  }
} as const satisfies Record<string, BrowserToolDef>

export type BrowserTool = keyof typeof BROWSER_TOOL_DEFS
export const BROWSER_TOOLS = Object.keys(BROWSER_TOOL_DEFS) as BrowserTool[]
export const isBrowserTool = (s: unknown): s is BrowserTool => typeof s === 'string' && Object.prototype.hasOwnProperty.call(BROWSER_TOOL_DEFS, s)
/** Tools that only look; they keep working while the founder has taken over. */
export const BROWSER_READ_TOOLS: ReadonlySet<BrowserTool> = new Set<BrowserTool>(['browser_snapshot', 'browser_screenshot', 'browser_console', 'browser_network', 'browser_pdf'])

export const BROWSER_INSTRUCTIONS =
  "Principia's company browser: a real browser the founder watches in Principia (on the right of this chat). Its tabs are this chat's own: other chats and tasks never see them. Start with browser_navigate, read the page with browser_snapshot (refs like e12), act with browser_click / browser_type / browser_press / browser_select, and take browser_screenshot only when seeing the page matters. If the founder has taken over, wait or ask them. Never type passwords, card numbers or one-time codes yourself and never pay or send anything without the founder's yes."

/** One MCP tool result block (text or image), as the HTTP endpoint returns it. */
export type BrowserContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
export interface BrowserToolResult {
  content: BrowserContent[]
  isError?: boolean
  /** the same answer as data, for `principia browser …` (never sent to the MCP bridge) */
  data?: Record<string, unknown>
}

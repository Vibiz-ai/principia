/**
 * CLI-FIRST.md §12.5 / §13.5 (the Extras phase): the browser tool ops as commands (the same code as the
 * principia-browser MCP tools: one copy), the new browser ops (eval, upload, download, cookies, pdf, device),
 * `open-url` on the founder's screen, `artifact share` through the founder's linked cloud, and the iOS Simulator.
 *
 * Browser ops act on the caller's own tabs (its chat, task or run: never an argument), so they are `mine`; the founder
 * names a business with --business and, optionally, whose tabs with --scope. Simulator writes are `mine` too: a board
 * task run may drive the simulator for its own work (a task run's writes are otherwise its task tree only).
 */
import { cmd, type TypedSpec } from '../define'
import type { FlagSpec } from '../types'

const SCOPE: FlagSpec = { name: 'scope', type: 'string', description: 'Founder only: whose tabs (founder, pane:<chat>, task:<task>, run:<run>; default founder). Everyone else always uses their own chat\'s or task\'s tabs' }
const REF: FlagSpec = { name: 'ref', type: 'string', required: true, description: 'The element ref from the last snapshot (e12)' }
const ELEMENT: FlagSpec = { name: 'element', type: 'string', description: 'What it is, in plain words (shown to the founder)' }
const DEVICE: FlagSpec = { name: 'device', type: 'string', description: 'A simulator by name or udid (default: the booted one)' }

type Rk = 'R' | 'W'
const op = (path: string, risk: Rk, summary: string, flags: FlagSpec[] = [], extra: { positional?: string[]; examples?: string[]; notes?: string[] } = {}): TypedSpec<'@browser.op'> =>
  cmd(path, '@browser.op', 'A', 'M', risk, summary, { flags: [...flags, SCOPE], ...extra })

export const BROWSER_OPS = [
  op('browser navigate', 'W', 'Open a url in your tabs (answers with the page snapshot)', [{ name: 'url', type: 'string', required: true, description: 'http(s) url, or a bare host like example.com' }, { name: 'newTab', type: 'boolean', description: 'In a new tab' }], {
    positional: ['url'],
    examples: ['principia browser navigate https://example.com']
  }),
  op('browser tabs', 'W', 'List, open, select or close your tabs', [{ name: 'action', type: 'string', enum: ['list', 'new', 'select', 'close'], description: 'What to do (default list)' }, { name: 'tabId', type: 'string', description: 'The tab (select, close)' }, { name: 'url', type: 'string', description: 'new: open this url' }], {
    positional: ['action']
  }),
  op('browser snapshot', 'R', 'The page as an outline with element refs (e12) to act on', [{ name: 'full', type: 'boolean', description: 'All text, not only the compact outline' }], { examples: ['principia browser snapshot --json'] }),
  op('browser click', 'W', 'Click an element by ref (answers with the new snapshot)', [REF, ELEMENT, { name: 'double', type: 'boolean', description: 'Double click' }, { name: 'button', type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button' }], { positional: ['ref'] }),
  op('browser hover', 'W', 'Move the mouse over an element by ref', [REF, ELEMENT], { positional: ['ref'] }),
  op('browser type', 'W', 'Type into an input by ref (replaces what is there unless --append)', [REF, { name: 'text', type: 'string', required: true, description: 'The text' }, ELEMENT, { name: 'submit', type: 'boolean', description: 'Press Enter after' }, { name: 'append', type: 'boolean', description: 'Keep what is there' }], { positional: ['ref', 'text'] }),
  op('browser press', 'W', 'Press a key or chord (Enter, Tab, Escape, Meta+a)', [{ name: 'key', type: 'string', required: true, description: 'The key' }], { positional: ['key'] }),
  op('browser select', 'W', 'Choose option(s) in a <select> by ref', [REF, { name: 'values', type: 'json', required: true, description: 'Values or labels (a JSON list, or one value)' }, ELEMENT], { positional: ['ref', 'values'] }),
  op('browser scroll', 'W', 'Scroll the page, or an element by ref into view', [{ name: 'ref', type: 'string', description: 'An element to bring into view' }, { name: 'direction', type: 'string', enum: ['down', 'up'], description: 'Which way' }, { name: 'pages', type: 'number', description: 'How far' }]),
  op('browser screenshot', 'R', 'A picture of the page (or one element) saved in the business folder', [{ name: 'ref', type: 'string', description: 'Only this element' }, { name: 'fullPage', type: 'boolean', description: 'The whole page' }]),
  op('browser back', 'W', 'Go back'),
  op('browser forward', 'W', 'Go forward'),
  op('browser reload', 'W', 'Reload the page'),
  op('browser console', 'R', 'Recent console messages and page errors', [{ name: 'level', type: 'string', enum: ['all', 'error', 'warning'], description: 'Which messages' }, { name: 'limit', type: 'number', description: 'How many' }]),
  op('browser network', 'R', 'Recent network requests (method, status, url)', [{ name: 'failed', type: 'boolean', description: 'Only failures and 4xx/5xx' }, { name: 'filter', type: 'string', description: 'A part of the url' }, { name: 'limit', type: 'number', description: 'How many' }]),
  op('browser wait', 'R', 'Wait for the page, a selector or text (or its going), or some seconds', [{ name: 'for', type: 'string', enum: ['load', 'selector', 'text', 'time'], description: 'What to wait for' }, { name: 'selector', type: 'string', description: 'A CSS selector' }, { name: 'text', type: 'string', description: 'Text on the page' }, { name: 'gone', type: 'boolean', description: 'Wait for it to go' }, { name: 'seconds', type: 'number', description: 'Seconds' }]),
  // §12.5, new
  op('browser eval', 'W', 'Run a JavaScript expression in the page and get its value as JSON', [{ name: 'expression', type: 'string', required: true, description: 'The expression (a promise is awaited)' }], {
    positional: ['expression'],
    examples: ['principia browser eval "document.title" --json']
  }),
  op('browser upload', 'W', 'Put files into a file input by ref (files from the business\'s artifacts, folder or projects only)', [REF, { name: 'files', type: 'json', required: true, description: 'Absolute paths (a JSON list, or one path)' }, ELEMENT], {
    positional: ['ref'],
    notes: ['Hidden files and key-like names (.env, *.pem, id_rsa…) are never uploaded.']
  }),
  op('browser download', 'W', 'Download a url (or the link / image at a ref) with the business\'s cookies into its artifacts', [{ name: 'url', type: 'string', description: 'http(s) url' }, { name: 'ref', type: 'string', description: 'A link or image ref' }, { name: 'name', type: 'string', description: 'Save as' }], {
    positional: ['url'],
    notes: ['A file that can run programs (.dmg, .pkg, .app, scripts…) is refused here: the founder downloads it in the browser panel.']
  }),
  cmd('browser cookies list', '@browser.op', 'A', 'M', 'R', 'This business\'s browser cookies: names, domains and sizes (values: in the Mac window only)', {
    flags: [{ name: 'url', type: 'string', description: 'Only cookies sent to this url' }, { name: 'domain', type: 'string', description: 'Only this domain' }, { name: 'values', type: 'boolean', description: 'Show the values: in the Mac window only (a cookie is a sign-in)' }, SCOPE],
    notes: ['A cookie\'s value is a sign-in: values are shown in the Mac window only. Agents, General and terminals get names, domains and sizes.']
  }),
  cmd('browser cookies set', '@browser.op', 'A', 'M', 'W', 'Set a cookie in this business\'s browser', {
    flags: [
      { name: 'url', type: 'string', required: true, description: 'The http(s) url it belongs to' },
      { name: 'name', type: 'string', required: true, description: 'Its name' },
      { name: 'value', type: 'string', required: true, description: 'Its value' },
      { name: 'domain', type: 'string', description: 'Domain (default: the url\'s host)' },
      { name: 'path', type: 'string', description: 'Path' },
      { name: 'secure', type: 'boolean', description: 'https only' },
      { name: 'httpOnly', type: 'boolean', description: 'Hidden from page scripts' },
      { name: 'expiresInS', type: 'number', description: 'Seconds it lives (default: until the browser forgets it)' },
      SCOPE
    ]
  }),
  cmd('browser cookies clear', '@browser.cookies.clear', 'A', 'M', 'X:delete', 'Forget this business\'s browser cookies (all, or for one url or domain)', {
    flags: [{ name: 'url', type: 'string', description: 'Only cookies sent to this url' }, { name: 'domain', type: 'string', description: 'Only this domain' }],
    notes: ['Signs the business out of the sites it is signed in to. An agent asks first.']
  }),
  op('browser pdf', 'W', 'Print the page to a PDF in the business\'s artifacts', [{ name: 'landscape', type: 'boolean', description: 'Landscape' }, { name: 'background', type: 'boolean', description: 'Print backgrounds (default on)' }, { name: 'name', type: 'string', description: 'File name' }]),
  op('browser device', 'W', 'Make this tab look like a device (iphone-15, iphone-se, pixel-8, ipad, desktop…) or --reset', [
    { name: 'name', type: 'string', description: 'A preset: iphone-15, iphone-15-pro-max, iphone-se, pixel-8, ipad, ipad-landscape, desktop' },
    { name: 'width', type: 'number', description: 'CSS pixels' },
    { name: 'height', type: 'number', description: 'CSS pixels' },
    { name: 'scale', type: 'number', description: 'Device pixel ratio' },
    { name: 'mobile', type: 'boolean', description: 'Mobile layout and touch' },
    { name: 'reset', type: 'boolean', description: 'Back to normal' }
  ], { positional: ['name'], examples: ['principia browser device iphone-15', 'principia browser device --reset'] })
]

export const OPEN_URL = [
  cmd('open-url', '@open-url', 'A', 'M', 'W', 'Open an http(s) link on the founder\'s screen (their default browser)', {
    positional: ['url'],
    flags: [{ name: 'url', type: 'string', required: true, description: 'An http:// or https:// link' }],
    notes: ['Agents: at most 3 a minute; every one is in the activity log. Other schemes (file:, ftp:, app links) are refused.'],
    examples: ['principia open-url https://example.com/report']
  }),
  // the window's own channel, kept for the founder
  cmd('app open-external', 'app:openExternal', 'H', 'F', 'W', 'Open an http(s) link in the default browser (the window\'s own door)')
]

export const ARTIFACT_SHARE = [
  cmd('artifact share', '@artifact.share', 'A', 'M', 'X:public_post', 'A private link to one artifact, through your linked cloud (expires; 7 days by default)', {
    positional: ['id'],
    flags: [
      { name: 'id', type: 'string', required: true, description: 'The artifact (art_…)' },
      { name: 'expires', type: 'string', description: 'How long the link works: 1h, 24h, 7d (default), at most 30d' }
    ],
    notes: ['Anyone with the link can open the file until it expires: an agent asks first. Needs this Mac linked to a cloud (Cloud in Settings).', 'Undo: principia artifact unshare <shr_…>.'],
    examples: ['principia artifact share art_123 --expires 24h --json']
  }),
  cmd('artifact shares', '@artifact.shares', 'A', 'B', 'R', 'The business\'s shared links that still work (the links themselves are only shown once)'),
  cmd('artifact unshare', '@artifact.unshare', 'A', 'M', 'W', 'Stop a shared link at once', {
    positional: ['id'],
    flags: [{ name: 'id', type: 'string', required: true, description: 'The share (shr_…, from artifact shares)' }]
  })
]

const SIM_PATH = { name: 'app', type: 'string', required: true, description: 'The .app built for the simulator' } as const
export const SIM = [
  cmd('sim list', '@sim.list', 'A', 'B', 'R', 'iOS simulators on this Mac (booted first)', {
    flags: [{ name: 'booted', type: 'boolean', description: 'Only booted ones' }],
    examples: ['principia sim list --json']
  }),
  cmd('sim boot', '@sim.boot', 'A', 'M', 'W', 'Boot a simulator (and show the Simulator app)', {
    positional: ['device'],
    flags: [{ name: 'device', type: 'string', required: true, description: 'Name or udid' }, { name: 'open', type: 'boolean', description: 'Show the Simulator app (default on)' }]
  }),
  cmd('sim shutdown', '@sim.shutdown', 'A', 'M', 'W', 'Shut a simulator down (or all)', {
    positional: ['device'],
    flags: [{ name: 'device', type: 'string', required: true, description: 'Name, udid or all' }]
  }),
  cmd('sim install', '@sim.install', 'A', 'M', 'W', 'Install a .app on a simulator', { positional: ['app'], flags: [SIM_PATH, DEVICE] }),
  cmd('sim launch', '@sim.launch', 'A', 'M', 'W', 'Launch an app by bundle id', {
    positional: ['bundleId'],
    flags: [{ name: 'bundleId', type: 'string', required: true, description: 'com.example.App' }, DEVICE, { name: 'args', type: 'json', description: 'Launch arguments (a JSON list)' }]
  }),
  cmd('sim open-url', '@sim.openUrl', 'A', 'M', 'W', 'Open a link (a web page or an app\'s deep link) in a simulator', {
    positional: ['url'],
    flags: [{ name: 'url', type: 'string', required: true, description: 'https://… or myapp://…' }, DEVICE]
  }),
  cmd('sim screenshot', '@sim.screenshot', 'A', 'M', 'W', 'A screenshot of a simulator into the business\'s artifacts', {
    flags: [DEVICE, { name: 'name', type: 'string', description: 'File name' }],
    examples: ['principia sim screenshot --json']
  }),
  cmd('sim record start', '@sim.record.start', 'A', 'M', 'W', 'Start recording a simulator\'s screen (stops by itself after 10 minutes)', { flags: [DEVICE, { name: 'name', type: 'string', description: 'File name' }] }),
  cmd('sim record stop', '@sim.record.stop', 'A', 'M', 'W', 'Stop the recording; the movie goes into the business\'s artifacts', { flags: [DEVICE] }),
  cmd('sim logs', '@sim.logs', 'A', 'B', 'R', 'A simulator\'s recent log (bounded)', {
    flags: [
      DEVICE,
      { name: 'last', type: 'string', description: 'How far back: 30s, 5m (default 1m), 1h' },
      { name: 'process', type: 'string', description: 'Only this process (the app\'s name)' },
      { name: 'predicate', type: 'string', description: 'A log predicate (instead of --process)' }
    ]
  })
]

export const EXTRAS = [...BROWSER_OPS, ...OPEN_URL, ...ARTIFACT_SHARE, ...SIM]

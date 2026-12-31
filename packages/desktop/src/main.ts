/**
 * Principia 2 for the Mac. One window running the bundled desktop client (packages/web) from app://principia/.
 * It reaches principiad on the VM through the relay, end to end encrypted, exactly like the phone; no Tailscale.
 * It can also run its own principiad on this Mac ("This Mac", local-runner.ts), off until the owner turns it on;
 * the client switches between the two servers.
 * The pairing lives in a Keychain-encrypted store (store.ts). Closing the window keeps the app running in the Dock so
 * "needs you" notifications and the badge keep coming; Cmd+Q quits.
 */
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, protocol, safeStorage, session, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LocalRunner } from './local-runner.ts'
import type { LocalServerState } from './local-server.ts'
import { serve } from './serve.ts'
import { startSessionSync } from './session-sync-host.ts'
import { SecureStore } from './store.ts'

const RELAY_URL = process.env.PRINCIPIA_RELAY_URL ?? 'https://principia-relay-549042264640.europe-west8.run.app'
const ORIGIN = 'app://principia'

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

if (!app.requestSingleInstanceLock()) app.quit()

let win: BrowserWindow | null = null
let quitting = false
let store: SecureStore
let local: LocalRunner
let sessions: ReturnType<typeof startSessionSync> | null = null
/** the port the loaded page's CSP allows for the local server (null: none) */
let cspPort: number | null = null

const webRoot = () => (app.isPackaged ? join(process.resourcesPath, 'web') : join(__dirname, '..', '..', 'web', 'dist'))
const serverRoot = () => (app.isPackaged ? join(process.resourcesPath, 'server') : join(__dirname, '..', 'out-server'))

/** non-secret app settings (the token lives in the SecureStore) */
interface Settings {
  localEnabled?: boolean
  localPort?: number
  /** the Mac's sessions on the VM (session-sync.ts): the last sync and how many the VM holds */
  sessionsSyncedAt?: string | null
  sessionsOnServer?: number | null
}
const settingsFile = () => join(app.getPath('userData'), 'settings.json')
function readSettings(): Settings {
  try {
    return JSON.parse(readFileSync(settingsFile(), 'utf8')) as Settings
  } catch {
    return {}
  }
}
function writeSettings(patch: Settings): void {
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(settingsFile(), JSON.stringify({ ...readSettings(), ...patch }, null, 2), { mode: 0o600 })
}

/** turns "This Mac" on or off; the page reloads when its CSP must name a new port */
async function setLocal(on: boolean): Promise<void> {
  writeSettings({ localEnabled: on })
  if (!on) return local.disable()
  const port = await local.choosePort()
  writeSettings({ localPort: port })
  if (port !== cspPort) {
    cspPort = port
    win?.webContents.reload()
  }
  await local.enable()
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 520,
    title: 'Principia',
    backgroundColor: '#0A0C0D',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: true,
    },
  })
  sessions?.attach(win.webContents)
  win.once('ready-to-show', () => win?.show())
  // never an invisible app: show the window even if the page is slow or failed
  setTimeout(() => win?.show(), 4000)
  win.webContents.on('did-fail-load', (_e, code, desc, url) => console.error(`load failed ${code} ${desc} ${url}`))
  win.webContents.on('render-process-gone', (_e, d) => console.error(`renderer gone: ${d.reason}`))
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 'warning') console.error(`page: ${e.message}`)
  })
  win.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    win?.hide()
  })
  // stay on the app; links out (the login pages, GitHub) open in the default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${ORIGIN}/`)) {
      e.preventDefault()
      if (/^https:\/\//.test(url)) void shell.openExternal(url)
    }
  })
  void win.loadURL(`${ORIGIN}/`)
}

function show(): void {
  if (!win) createWindow()
  else {
    win.show()
    win.focus()
  }
}

function menu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { label: 'Chats', accelerator: 'CmdOrCtrl+1', click: () => win?.webContents.send('principia:nav', 'chats') },
          { label: 'Schedule', accelerator: 'CmdOrCtrl+2', click: () => win?.webContents.send('principia:nav', 'schedule') },
          { label: 'Projects', accelerator: 'CmdOrCtrl+3', click: () => win?.webContents.send('principia:nav', 'projects') },
          { label: 'Connections', accelerator: 'CmdOrCtrl+4', click: () => win?.webContents.send('principia:nav', 'connections') },
          { type: 'separator' },
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
    ]),
  )
}

ipcMain.on('principia:store', (e, op: 'get' | 'set' | 'remove', key: string, value?: string) => {
  if (e.senderFrame?.url.startsWith(`${ORIGIN}/`) !== true) return void (e.returnValue = null)
  if (op === 'get') e.returnValue = store.getItem(key)
  else if (op === 'set') e.returnValue = (store.setItem(key, String(value)), null)
  else e.returnValue = (store.removeItem(key), null)
})
ipcMain.on('principia:badge', (_e, n: number) => app.setBadgeCount(Math.max(0, Math.floor(Number(n) || 0))))
ipcMain.on('principia:notify', (_e, n: { title: string; body: string; route?: string }) => {
  if (!Notification.isSupported()) return
  const note = new Notification({ title: String(n.title).slice(0, 200), body: String(n.body ?? '').slice(0, 300) })
  note.on('click', () => {
    show()
    if (n.route) win?.webContents.send('principia:nav', String(n.route))
  })
  note.show()
})
const fromApp = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => e.senderFrame?.url.startsWith(`${ORIGIN}/`) === true
ipcMain.on('principia:local:state', (e) => {
  e.returnValue = fromApp(e) ? local.state() : null
})
ipcMain.on('principia:local:token', (e) => {
  e.returnValue = fromApp(e) ? local.token() : null
})
ipcMain.handle('principia:local:set', async (e, on: boolean) => {
  if (!fromApp(e)) return null
  await setLocal(on === true)
  return local.state()
})
ipcMain.on('principia:clipboard-pair', (e) => {
  if (!fromApp(e)) return void (e.returnValue = null)
  const t = openedLink ?? clipboard.readText().trim()
  openedLink = null
  e.returnValue = PAIR_LINK.test(t) ? t : null
})

/** A principia://pair link opened from the browser. The page only fills it in; the owner still presses Pair. */
const PAIR_LINK = /^principia:\/\/pair\?/
let openedLink: string | null = null
app.on('open-url', (e, url) => {
  e.preventDefault()
  if (!PAIR_LINK.test(url)) return
  openedLink = url
  void app.whenReady().then(() => {
    show()
    // the VM's side of the app: when it is not paired, that is the pairing screen, and it takes the link
    win?.webContents.send('principia:nav', '@vm/')
    setTimeout(() => {
      if (openedLink !== url || !win) return
      openedLink = null
      void dialog.showMessageBox(win, { message: 'This Mac already has a VM', detail: 'Principia on the Mac shows one VM at a time. To use the other one, sign out of this one first, then open the link again.' })
    }, 5000)
  })
})

app.on('second-instance', show)
app.on('activate', show)
app.on('before-quit', () => {
  quitting = true
})
// stop the local principiad before exiting (agents keep running in the session daemon, see local-runner.ts)
let stopped = false
app.on('will-quit', (e) => {
  if (stopped || !local) return
  e.preventDefault()
  stopped = true
  sessions?.stop()
  const done = () => app.quit()
  void Promise.race([local.stop(), new Promise((r) => setTimeout(r, 8000))]).finally(done)
})

void app.whenReady().then(async () => {
  // also when the first Principia app is installed, which knows these links too
  if (app.isPackaged) app.setAsDefaultProtocolClient('principia')
  store = new SecureStore(join(app.getPath('userData'), 'pairing.json'), safeStorage)
  const settings = readSettings()
  local = new LocalRunner({
    // ~/Library/Application Support/Principia 2 (userData itself is named after the package, @principia/desktop)
    userData: join(app.getPath('appData'), 'Principia 2'),
    serverRoot: serverRoot(),
    webDir: existsSync(join(webRoot(), 'index.html')) ? webRoot() : null,
    execPath: process.execPath,
    store,
    ...(settings.localPort ? { preferredPort: settings.localPort } : {}),
    onState: (st: LocalServerState) => win?.webContents.send('principia:local:changed', st),
    log: (m) => console.log(m),
  })
  // PRINCIPIA_DESKTOP_LOCAL=1 turns "This Mac" on (and keeps it on), =0 off
  const forced = process.env.PRINCIPIA_DESKTOP_LOCAL
  const enabled = forced === '1' ? true : forced === '0' ? false : settings.localEnabled === true
  if (forced === '1' || forced === '0') writeSettings({ localEnabled: enabled })
  if (enabled) {
    try {
      cspPort = await local.choosePort()
      writeSettings({ localPort: cspPort })
    } catch (e) {
      console.error(`local server: ${String(e)}`)
    }
  }
  protocol.handle('app', (req) => serve(webRoot(), req.url, RELAY_URL, cspPort))
  // only notifications, clipboard writes (Copy buttons) and the microphone (voice messages); no camera, no location
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb, details) => {
    const media = perm === 'media' ? ((details as { mediaTypes?: string[] }).mediaTypes ?? []) : null
    cb(perm === 'notifications' || perm === 'clipboard-sanitized-write' || (media !== null && media.length > 0 && media.every((t) => t === 'audio')))
  })
  // the Mac's Claude Code and Codex sessions, sent to the VM as text digests (session-sync.ts)
  sessions = startSessionSync({
    ipcMain,
    origin: ORIGIN,
    workerFile: join(__dirname, 'session-worker.cjs'),
    memoFile: join(app.getPath('userData'), 'session-sync.json'),
    home: app.getPath('home'),
    env: process.env,
    // "This Mac" agents' worktrees and files (their sessions are that server's, not the owner's)
    exclude: [join(app.getPath('appData'), 'Principia 2')],
    initial: { lastSyncAt: settings.sessionsSyncedAt ?? null, sessions: settings.sessionsOnServer ?? null },
    saveStatus: (s) => writeSettings({ sessionsSyncedAt: s.lastSyncAt, sessionsOnServer: s.sessions }),
    log: (m) => console.log(m),
  })
  menu()
  createWindow()
  if (enabled) void local.enable()
})

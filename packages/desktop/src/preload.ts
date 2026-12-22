/** The bridge the desktop client sees as `window.principiaDesktop` (packages/web/src/lib/desktop.ts). */
import { contextBridge, ipcRenderer } from 'electron'

const RELAY_URL = process.env.PRINCIPIA_RELAY_URL ?? 'https://principia-relay-549042264640.europe-west8.run.app'

contextBridge.exposeInMainWorld('principiaDesktop', {
  relayUrl: RELAY_URL,
  store: {
    getItem: (k: string): string | null => ipcRenderer.sendSync('principia:store', 'get', String(k)) as string | null,
    setItem: (k: string, v: string): void => void ipcRenderer.sendSync('principia:store', 'set', String(k), String(v)),
    removeItem: (k: string): void => void ipcRenderer.sendSync('principia:store', 'remove', String(k)),
  },
  setBadge: (n: number) => ipcRenderer.send('principia:badge', Number(n) || 0),
  notify: (n: { title: string; body: string; route?: string }) => ipcRenderer.send('principia:notify', { title: String(n.title), body: String(n.body ?? ''), route: n.route ? String(n.route) : undefined }),
  onNavigate: (fn: (route: string) => void) => {
    const h = (_e: unknown, r: string) => fn(String(r))
    ipcRenderer.on('principia:nav', h)
    return () => void ipcRenderer.removeListener('principia:nav', h)
  },
  clipboardPairLink: (): string | null => ipcRenderer.sendSync('principia:clipboard-pair') as string | null,
  /** "This Mac": the app's own principiad (local-runner.ts) */
  local: {
    state: (): unknown => ipcRenderer.sendSync('principia:local:state'),
    token: (): string | null => ipcRenderer.sendSync('principia:local:token') as string | null,
    setEnabled: (on: boolean): Promise<unknown> => ipcRenderer.invoke('principia:local:set', on === true),
    onState: (fn: (s: unknown) => void) => {
      const h = (_e: unknown, st: unknown) => fn(st)
      ipcRenderer.on('principia:local:changed', h)
      return () => void ipcRenderer.removeListener('principia:local:changed', h)
    },
  },
})

window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add('desktop')
  const drag = document.createElement('div')
  drag.className = 'drag'
  document.body.appendChild(drag)
})

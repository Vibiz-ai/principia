/**
 * The Mac app (packages/desktop) runs this client in its own window and exposes `window.principiaDesktop` from its
 * preload: where the relay is, a Keychain-encrypted store for the pairing (instead of localStorage), the Dock badge,
 * and native notifications. In a browser it is undefined and everything works as before.
 */
import type { KeyValueStore } from './relay.ts'

/** "This Mac": the app's own principiad (packages/desktop local-runner.ts), as the main process reports it. */
export interface LocalServerState {
  enabled: boolean
  status: 'off' | 'starting' | 'running' | 'stopping' | 'error'
  /** http://127.0.0.1:<port> once running */
  url: string | null
  port: number | null
  error: string | null
  logFile: string
  cliShim: string
  deviceId: string | null
}

export interface LocalServerBridge {
  state(): LocalServerState | null
  /** the app's device token for the local server (Keychain-backed, held by the main process), null unless running */
  token(): string | null
  setEnabled(on: boolean): Promise<unknown>
  onState(fn: (s: LocalServerState) => void): () => void
}

export interface DesktopBridge {
  relayUrl: string
  store: KeyValueStore
  setBadge(count: number): void
  notify(n: { title: string; body: string; route?: string }): void
  /** routes the main process asks for (a notification was clicked) */
  onNavigate(fn: (route: string) => void): () => void
  /** a principia://pair link on the clipboard, or null */
  clipboardPairLink(): string | null
  /** absent in builds of the app without "This Mac" */
  local?: LocalServerBridge
}

export const desktop: DesktopBridge | undefined = (globalThis as { principiaDesktop?: DesktopBridge }).principiaDesktop

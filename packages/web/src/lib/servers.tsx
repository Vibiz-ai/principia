/**
 * The Mac app's servers: "VM" (the relay pairing, as always) and "This Mac" (the app's own principiad, when the
 * owner turned it on). The owner switches in the sidebar and in Connections → Servers; the App remounts with the
 * other server's client. In a plain browser there is no ServersContext and nothing here is used.
 */
import { createContext, useContext } from 'react'
import type { KeyValueStore } from './relay.ts'
import type { LocalServerState } from './desktop.ts'

export type ServerId = 'vm' | 'local'

export interface ServerEntry {
  id: ServerId
  name: string
  /** one line under the name */
  detail: string
  tone: 'ok' | 'starting' | 'off' | 'error'
}

export const LOCAL_NAME = 'This Mac'

export function serverEntries(o: { vmName: string | null; vmPaired: boolean; local: LocalServerState | null }): ServerEntry[] {
  const list: ServerEntry[] = [{ id: 'vm', name: o.vmName ?? 'VM', detail: o.vmPaired ? 'VM · through the relay' : 'VM · not paired yet', tone: o.vmPaired ? 'ok' : 'off' }]
  const l = o.local
  if (l?.enabled) {
    const detail =
      l.status === 'running' ? `Runs agents on this Mac · port ${l.port}` : l.status === 'error' ? `Did not start: ${l.error ?? 'unknown error'}` : l.status === 'starting' ? 'Starting…' : 'Stopped'
    list.push({ id: 'local', name: LOCAL_NAME, detail, tone: l.status === 'running' ? 'ok' : l.status === 'error' ? 'error' : l.status === 'starting' ? 'starting' : 'off' })
  }
  return list
}

export const ACTIVE_KEY = 'principia.activeServer'

/** The server to show: the saved choice while it exists; with none saved, This Mac when the VM is not paired. */
export function chooseActive(saved: string | null, o: { vmPaired: boolean; local: LocalServerState | null }): ServerId {
  if (saved === 'local' && o.local?.enabled) return 'local'
  if (saved === 'vm') return 'vm'
  return !o.vmPaired && o.local?.enabled ? 'local' : 'vm'
}

export function loadActive(store: KeyValueStore | undefined): string | null {
  try {
    return store?.getItem(ACTIVE_KEY) ?? null
  } catch {
    return null
  }
}

export function saveActive(store: KeyValueStore | undefined, id: ServerId): void {
  store?.setItem(ACTIVE_KEY, id)
}

/** A route that names its server (a notification from the server not on screen): `@local/agents/x`. */
export function parseServerRoute(route: string): { server: ServerId; route: string } | null {
  const m = /^@(vm|local)(?:\/(.*))?$/.exec(route)
  return m ? { server: m[1] as ServerId, route: m[2] ?? '' } : null
}

export interface ServersApi {
  entries: ServerEntry[]
  active: ServerId
  switchTo(id: ServerId): void
  local: LocalServerState | null
  /** null: this app has no "This Mac" */
  setLocalEnabled: ((on: boolean) => Promise<void>) | null
  /** what needs the owner on the server not on screen (for the Dock badge) */
  otherNeeds: number
}

export const ServersContext = createContext<ServersApi | null>(null)

/** null outside the Mac app */
export function useServers(): ServersApi | null {
  return useContext(ServersContext)
}

/** Where the agents on screen run, in words: "the VM", or "this Mac" when the Mac app shows its own. */
export function useWhere(): string {
  return useServers()?.active === 'local' ? 'this Mac' : 'the VM'
}

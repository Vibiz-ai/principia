/**
 * The Mac app sends the Mac's Claude Code and Codex sessions to the VM (packages/desktop session-sync.ts). The app's
 * main process reads the files and makes the digests; the VM's tunnel is this page's (the pairing lives here), so
 * the page runs the two calls it needs: session.import.state and session.import, and nothing else.
 *
 * <MacSessionSync /> serves those calls while the VM is paired (its own short-lived tunnel, closed when idle);
 * <MacSessionsStatus /> is the quiet line in Connections → Servers. Both render nothing outside the Mac app.
 */
import { useEffect, useState } from 'react'
import { createRelayClient, loadRelaySession } from './relay.ts'
import { newIdempotencyKey, type PrincipiaClient } from './client.ts'
import { desktop } from './desktop.ts'

export interface MacSessionsStatus {
  running: boolean
  lastSyncAt: string | null
  sessions: number | null
  sent: number
  error: string | null
}

interface MacSessionsBridge {
  serve(run: (name: string, args: unknown) => Promise<unknown>): () => void
  status(): MacSessionsStatus | null
  onStatus(fn: (s: MacSessionsStatus) => void): () => void
}

const bridge = (): MacSessionsBridge | undefined => (desktop as { sessions?: MacSessionsBridge } | undefined)?.sessions

const ALLOWED = new Set(['session.import.state', 'session.import'])
/** the tunnel closes this long after the last call */
const IDLE_MS = 60_000

export function MacSessionSync({ vmPaired }: { vmPaired: boolean }) {
  useEffect(() => {
    const b = bridge()
    if (!b || !desktop || !vmPaired) return
    const relayUrl = desktop.relayUrl
    let client: PrincipiaClient | null = null
    let idle: ReturnType<typeof setTimeout> | null = null
    const close = () => {
      client?.stream.close()
      client = null
    }
    const off = b.serve(async (name, args) => {
      if (!ALLOWED.has(name)) throw new Error(`the app may not run ${name} for session sync`)
      if (idle) clearTimeout(idle)
      try {
        if (!client) {
          const s = loadRelaySession()
          if (!s) throw new Error('this app is not paired with the VM')
          client = createRelayClient({ ...s, relayUrl }, { live: false })
        }
        const out =
          name === 'session.import'
            ? await client.cmd('session.import', args as never, { idempotencyKey: newIdempotencyKey() })
            : await client.cmd('session.import.state', args as never)
        if (out.status !== 'ok') throw new Error(`${name} asked for an approval`)
        return out.result
      } finally {
        idle = setTimeout(close, IDLE_MS)
      }
    })
    return () => {
      off()
      if (idle) clearTimeout(idle)
      close()
    }
  }, [vmPaired])
  return null
}

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}

export function macSessionsLine(s: MacSessionsStatus | null, now: number): string | null {
  if (!s) return null
  if (s.running) return `Sending this Mac's sessions to the VM…${s.sent ? ` ${s.sent.toLocaleString('en-US')} so far` : ''}`
  const count = s.sessions !== null ? ` · ${s.sessions.toLocaleString('en-US')} sessions` : ''
  if (s.error) return `Mac sessions: the last sync failed (${s.error})${s.lastSyncAt ? `; synced ${ago(s.lastSyncAt, now)}${count}` : ''}`
  return s.lastSyncAt ? `Mac sessions synced ${ago(s.lastSyncAt, now)}${count}` : null
}

export function MacSessionsStatus() {
  const b = bridge()
  const [s, setS] = useState<MacSessionsStatus | null>(() => b?.status() ?? null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => b?.onStatus(setS), [])
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])
  const line = macSessionsLine(s, now)
  return line ? <p className="muted small">{line}</p> : null
}

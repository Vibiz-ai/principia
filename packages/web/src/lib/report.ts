/** What the person sees, told to their own server (link/reporter.ts). */
import { reporter } from '@principia/link/reporter'
import { useEffect } from 'react'
import type { PrincipiaClient } from './client.ts'
import { desktop } from './desktop.ts'

export function useReports(client: PrincipiaClient): void {
  useEffect(() => {
    const off = reporter.attach(desktop ? 'mac' : 'web', (r) => client.cmd('client.report', r))
    let gone: number | null = null
    const offState = client.stream.onState((s) => {
      if (s !== 'open') gone ??= Date.now()
      else if (gone !== null) {
        const ms = Date.now() - gone
        gone = null
        if (ms > 2_000) reporter.add('offline', 'connection', { ms })
      }
    })
    const crash = (e: ErrorEvent) => reporter.add('crash', e.message || 'error', { detail: (e.error as Error | undefined)?.stack })
    const rejected = (e: PromiseRejectionEvent) => reporter.add('crash', String((e.reason as Error | undefined)?.message ?? e.reason), { detail: (e.reason as Error | undefined)?.stack })
    globalThis.addEventListener('error', crash)
    globalThis.addEventListener('unhandledrejection', rejected)
    return () => {
      off()
      offState()
      globalThis.removeEventListener('error', crash)
      globalThis.removeEventListener('unhandledrejection', rejected)
    }
  }, [client])
}

/** After the next paint: is the message they just sent on screen, and how long did that take? */
export function reportShown(localId: string, at: number): void {
  if (!globalThis.requestAnimationFrame || document.visibilityState !== 'visible') return
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const ms = Date.now() - at
      if (document.querySelector(`[data-out="${localId}"]`)) reporter.add('timing', 'message shown', { ms })
      else reporter.add('error', 'message not shown', { ms, detail: globalThis.location.hash.split('/')[1] ?? '' })
    }),
  )
}

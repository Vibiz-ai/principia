/**
 * Tells the person's own server what they saw: calls that failed or were slow, crashes, and how long their messages
 * took. Collected and sent every few seconds; what they wrote is never in it. One per app.
 */
import { PrincipiaError, type ArgsOf, type ClientEvent } from '@principia/protocol'

type Report = ArgsOf<'client.report'>
type Send = (r: Report) => Promise<unknown>

export const SLOW_MS = 3_000
const KEEP = 100
const FLUSH_MS = 5_000
const RETRY_MS = 30_000
/** these take as long as they take */
const PATIENT = new Set(['agent.wait', 'voice.transcribe', 'image.upload', 'backup.run', 'session.import', 'server.resize'])

export class Reporter {
  private events: ClientEvent[] = []
  private to: { app: Report['app']; send: Send } | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  /** Where reports go from now on; the returned function ends it. */
  attach(app: Report['app'], send: Send): () => void {
    const to = { app, send }
    this.to = to
    if (this.events.length) this.later(FLUSH_MS)
    return () => {
      if (this.to === to) this.to = null
    }
  }

  add(kind: ClientEvent['kind'], what: string, o: { ms?: number | undefined; detail?: string | undefined } = {}): void {
    const e: ClientEvent = {
      at: new Date().toISOString(),
      kind,
      what: what.slice(0, 200) || 'unknown',
      ...(o.ms !== undefined ? { ms: Math.max(0, Math.round(o.ms)) } : {}),
      ...(o.detail ? { detail: o.detail.slice(0, 1000) } : {}),
    }
    // a server out of reach fails every call: one line says it
    const same = kind === 'error' || kind === 'crash' ? this.events.find((x) => x.kind === kind && x.what === e.what && x.detail === e.detail) : undefined
    if (same) same.times = (same.times ?? 1) + 1
    else this.events = [...this.events, e].slice(-KEEP)
    this.later(FLUSH_MS)
  }

  /** Runs a call and notes it when it fails or is slow. */
  async watch<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (name.startsWith('client.')) return run()
    const t0 = Date.now()
    try {
      const r = await run()
      const ms = Date.now() - t0
      if (ms >= SLOW_MS && !PATIENT.has(name)) this.add('slow', name, { ms })
      return r
    } catch (e) {
      const pe = PrincipiaError.from(e)
      this.add('error', name, { ms: Date.now() - t0, detail: `${pe.code}: ${pe.message}` })
      throw e
    }
  }

  async flush(): Promise<void> {
    const to = this.to
    if (!to || !this.events.length) return
    const events = this.events
    this.events = []
    try {
      await to.send({ app: to.app, events })
    } catch (e) {
      // a server from before reports
      if (PrincipiaError.from(e).code === 'unknown_command') {
        if (this.to === to) this.to = null
        return
      }
      this.events = [...events, ...this.events].slice(-KEEP)
      this.later(RETRY_MS)
    }
  }

  private later(ms: number): void {
    if (this.timer || !this.to) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, ms)
    ;(this.timer as { unref?: () => void }).unref?.()
  }
}

export const reporter = new Reporter()

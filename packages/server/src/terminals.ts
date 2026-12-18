/** One writer per terminal. Other clients view; terminal.take moves the writer (the previous one becomes a viewer). */
import type { EventBus } from './events.ts'

export class Terminals {
  private writers = new Map<string, { writer: string; deviceId: string | null }>()
  private readonly bus: EventBus
  constructor(bus: EventBus) {
    this.bus = bus
  }

  writerOf(agentId: string): string | null {
    return this.writers.get(agentId)?.writer ?? null
  }

  take(agentId: string, writer: string, deviceId: string | null): void {
    if (this.writers.get(agentId)?.writer === writer) return
    this.writers.set(agentId, { writer, deviceId })
    this.bus.publish({ type: 'terminal.writer', agentId, writer, deviceId })
  }

  /** may this writer type? The first owner to type becomes the writer when nobody is. */
  mayWrite(agentId: string, writer: string, deviceId: string | null): boolean {
    const cur = this.writers.get(agentId)
    if (!cur) {
      this.take(agentId, writer, deviceId)
      return true
    }
    return cur.writer === writer
  }

  release(agentId: string): void {
    if (this.writers.delete(agentId)) this.bus.publish({ type: 'terminal.writer', agentId, writer: null, deviceId: null })
  }
}

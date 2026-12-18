/**
 * One writer per terminal. Other clients view; terminal.take moves the writer (the previous one becomes a viewer).
 * Writer ids follow protocol `writerId`: `conn:<connId>` (one /v1/stream connection, terminal.take with connId),
 * `device:<deviceId>` (every connection of that device) or `socket` (the owner's unix socket).
 */
import { PrincipiaError, writerId } from '@principia/protocol'
import type { EventBus } from './events.ts'

export class Terminals {
  private writers = new Map<string, { writer: string; deviceId: string | null }>()
  /** live stream connections: connId -> the device/socket writer id of whoever opened it */
  private conns = new Map<string, { base: string; deviceId: string | null }>()
  private readonly bus: EventBus
  constructor(bus: EventBus) {
    this.bus = bus
  }

  /** the device/socket writer id of an owner caller */
  static base(deviceId: string | null): string {
    return deviceId ? writerId.device(deviceId) : writerId.socket
  }

  registerConn(connId: string, deviceId: string | null): void {
    this.conns.set(connId, { base: Terminals.base(deviceId), deviceId })
  }

  dropConn(connId: string): void {
    this.conns.delete(connId)
  }

  writerOf(agentId: string): string | null {
    return this.writers.get(agentId)?.writer ?? null
  }

  /** terminal.take: the writer becomes this caller's connection (connId) or the whole device/socket */
  takeFor(agentId: string, deviceId: string | null, connId: string | undefined): string {
    const base = Terminals.base(deviceId)
    let writer = base
    if (connId !== undefined) {
      const c = this.conns.get(connId)
      if (!c || c.base !== base) throw new PrincipiaError('forbidden', 'that stream connection is not yours (or is closed)')
      writer = writerId.conn(connId)
    }
    this.take(agentId, writer, deviceId)
    return writer
  }

  take(agentId: string, writer: string, deviceId: string | null): void {
    if (this.writers.get(agentId)?.writer === writer) return
    this.writers.set(agentId, { writer, deviceId })
    this.bus.publish({ type: 'terminal.writer', agentId, writer, deviceId })
  }

  /** is this connection the writer (by its own conn id, or by its device/socket id)? */
  isWriter(agentId: string, connId: string, deviceId: string | null): boolean {
    const cur = this.writers.get(agentId)?.writer
    return cur === writerId.conn(connId) || cur === Terminals.base(deviceId)
  }

  /**
   * May this connection type? When nobody writes (or the writer's connection is gone), the first owner connection
   * to type becomes the writer.
   */
  mayWrite(agentId: string, connId: string, deviceId: string | null): boolean {
    const cur = this.writers.get(agentId)
    const stale = cur?.writer.startsWith('conn:') && !this.conns.has(cur.writer.slice(5))
    if (!cur || stale) {
      this.take(agentId, writerId.conn(connId), deviceId)
      return true
    }
    return this.isWriter(agentId, connId, deviceId)
  }

  release(agentId: string): void {
    if (this.writers.delete(agentId)) this.bus.publish({ type: 'terminal.writer', agentId, writer: null, deviceId: null })
  }
}

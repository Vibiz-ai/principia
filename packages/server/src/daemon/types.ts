/**
 * What principiad needs from the session daemon. Coded against the protocol (`daemon` namespace of
 * @principia/protocol, docs/V2.md §7.5). `SocketDaemonClient` speaks the socket protocol directly; when
 * @principia/daemon's own `client` lands it can be dropped in behind this same interface. Tests use `FakeDaemon`.
 */
import type { daemon } from '@principia/protocol'
import type { z } from 'zod'

type Methods = typeof daemon.DAEMON_METHODS
export type DaemonMethod = keyof Methods
export type DaemonParams<M extends DaemonMethod> = z.input<Methods[M]['params']>
export type DaemonResult<M extends DaemonMethod> = z.output<Methods[M]['result']>

export interface DaemonClient {
  request<M extends DaemonMethod>(m: M, p: DaemonParams<M>): Promise<DaemonResult<M>>
  /** fire-and-forget methods: write, mark */
  cast(m: 'write' | 'mark', p: DaemonParams<'write'> | DaemonParams<'mark'>): void
  /** data/exit events for attached processes */
  onEvent(fn: (ev: daemon.DaemonEvent) => void): () => void
  /** called after every (re)connect, so principiad can re-attach its processes */
  onConnect(fn: () => void): () => void
  connected(): boolean
  hello(): daemon.DaemonHello | null
  close(): void
}

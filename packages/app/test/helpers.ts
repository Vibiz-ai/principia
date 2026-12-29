import { newId, type Agent, type Approval, type CmdResponse } from '@principia/protocol'
import type { WsLike } from '../src/lib/transport.ts'

export const T = '2026-12-18T09:00:00.000Z'
export const meta = (cmd: string) => ({ cmd, requestId: newId('request'), protocol: '2.0', replayed: false, durationMs: 1 })

export function ok(cmd: string, result: unknown): CmdResponse {
  return { status: 'ok', result, meta: meta(cmd) }
}

export function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: newId('agent'),
    projectId: newId('project'),
    worktreeId: null,
    parentId: null,
    name: 'fix-bug',
    cli: 'claude',
    model: null,
    permissionMode: null,
    state: 'busy',
    stateReason: null,
    stateDetail: null,
    sessionId: null,
    procId: null,
    origin: { kind: 'owner', deviceId: null },
    sandboxed: false,
    limits: { wallTimeMin: 240, stuckAfterMin: 20, dailyBudgetUsd: null, memoryMaxMb: 4096 },
    report: null,
    costUsdToday: 0,
    createdAt: T,
    updatedAt: T,
    lastEventAt: null,
    avatar: null,
    endedAt: null,
    pinnedAt: null,
    clearedAt: null,
    subagentsRunning: 0,
    ...over,
  }
}

export function approval(over: Partial<Approval> = {}): Approval {
  return {
    id: newId('approval'),
    kind: 'permission',
    risky: false,
    status: 'pending',
    agentId: null,
    contactId: null,
    cmd: null,
    args: null,
    title: 'Run rm -rf build',
    detail: 'Bash: rm -rf build',
    idempotencyKey: null,
    requestedAt: T,
    expiresAt: '2026-12-18T10:00:00.000Z',
    decidedAt: null,
    decidedBy: null,
    note: null,
    ...over,
  }
}

/** An in-memory WebSocket pair: the test drives the far end. */
export class FakeWs implements WsLike {
  onopen: WsLike['onopen'] = null
  onmessage: WsLike['onmessage'] = null
  onclose: WsLike['onclose'] = null
  onerror: WsLike['onerror'] = null
  sent: string[] = []
  closed = false
  /** the far end's reaction to each message the client sends */
  peer: ((data: string, ws: FakeWs) => void) | null = null
  readonly url: string
  constructor(url: string) {
    this.url = url
  }
  send(data: string): void {
    if (this.closed) throw new Error('socket closed')
    this.sent.push(data)
    this.peer?.(data, this)
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    queueMicrotask(() => this.onclose?.({ code: 1000, reason: 'closed' }))
  }
  /** far end -> client */
  deliver(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) })
  }
  open(): void {
    queueMicrotask(() => this.onopen?.({}))
  }
  drop(reason = 'dropped'): void {
    this.closed = true
    this.onclose?.({ code: 1006, reason })
  }
}

export const tick = () => new Promise<void>((r) => setTimeout(r, 0))

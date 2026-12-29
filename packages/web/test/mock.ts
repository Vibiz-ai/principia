import { PrincipiaError, getCommand, type CommandName, type LiveMessage, type PrincipiaEvent } from '@principia/protocol'
import type { CmdOutcome, ConnectionState, PrincipiaClient, StreamClient, TerminalHandlers } from '../src/lib/client.ts'

export interface Call {
  cmd: string
  args: any
  key: string | undefined
}

type Handler = (args: any) => unknown | Promise<unknown>

/**
 * A PrincipiaClient double: handlers per command (the return value is the `ok` result; throw for errors; return
 * `{ __pending: approval }` for pending_approval). Results are checked against the protocol's result schema so
 * fixtures cannot drift from the contract.
 */
export function mockClient(handlers: Record<string, Handler>, opts: { connId?: string } = {}) {
  const calls: Call[] = []
  const eventFns = new Set<(e: PrincipiaEvent) => void>()
  const liveFns = new Set<(l: LiveMessage) => void>()
  const resyncFns = new Set<() => void>()
  const stateFns = new Set<(s: ConnectionState) => void>()
  let state: ConnectionState = 'open'
  const terms = new Map<string, TerminalHandlers>()
  const termSent: { agentId: string; kind: 'input' | 'resize'; data: unknown }[] = []
  let seq = 0

  const stream: StreamClient = {
    onEvent: (fn) => (eventFns.add(fn), () => void eventFns.delete(fn)),
    onLive: (fn) => (liveFns.add(fn), () => void liveFns.delete(fn)),
    onResync: (fn) => (resyncFns.add(fn), () => void resyncFns.delete(fn)),
    onState: (fn) => (stateFns.add(fn), () => void stateFns.delete(fn)),
    state: () => state,
    connId: () => opts.connId ?? 'conn_me',
    attachTerminal(agentId, h) {
      terms.set(agentId, h)
      return {
        input: (data) => termSent.push({ agentId, kind: 'input', data }),
        resize: (cols, rows) => termSent.push({ agentId, kind: 'resize', data: [cols, rows] }),
        detach: () => void terms.delete(agentId),
      }
    },
    close: () => {},
  }

  const client: PrincipiaClient = {
    stream,
    async cmd<N extends CommandName>(name: N, args: any, o: { idempotencyKey?: string } = {}): Promise<CmdOutcome<N>> {
      calls.push({ cmd: name, args, key: o.idempotencyKey })
      const spec = getCommand(name)!
      if (spec.mutates && !o.idempotencyKey) throw new Error(`${name} called without an idempotency key`)
      const h = handlers[name]
      if (!h) throw new PrincipiaError('not_found', `mock has no handler for ${name}`)
      const out = (await h(args)) as any
      if (out && typeof out === 'object' && '__pending' in out) return { status: 'pending_approval', approval: out.__pending }
      return { status: 'ok', result: spec.result.parse(out) as any }
    },
  }

  return {
    client,
    calls,
    termSent,
    callsOf: (name: string) => calls.filter((c) => c.cmd === name),
    emit(body: PrincipiaEvent['body']) {
      const e = { seq: ++seq, at: new Date().toISOString(), body } as PrincipiaEvent
      for (const fn of eventFns) fn(e)
    },
    live(l: LiveMessage) {
      for (const fn of liveFns) fn(l)
    },
    connection(s: ConnectionState) {
      state = s
      for (const fn of stateFns) fn(s)
    },
    resync() {
      for (const fn of resyncFns) fn()
    },
    term(agentId: string) {
      return terms.get(agentId)
    },
  }
}

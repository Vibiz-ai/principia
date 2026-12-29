import { PrincipiaError, isRetryable, type ArgsIn, type CommandName, type PrincipiaEvent, type ResultOf } from '@principia/protocol'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { newIdempotencyKey, type CmdOutcome, type ConnectionState, type PrincipiaClient } from './client.ts'

const ClientContext = createContext<PrincipiaClient | null>(null)

export function ClientProvider({ client, children }: { client: PrincipiaClient; children: ReactNode }) {
  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>
}

export function useClient(): PrincipiaClient {
  const c = useContext(ClientContext)
  if (!c) throw new Error('useClient outside ClientProvider')
  return c
}

export function errorText(e: unknown): string {
  const pe = PrincipiaError.from(e)
  return pe.hint ? `${pe.message} (${pe.hint})` : pe.message
}

/** Calls `fn` for every stream event (and with null on resync, meaning: refetch). */
export function useEvents(fn: (e: PrincipiaEvent | null) => void): void {
  const client = useClient()
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    const off1 = client.stream.onEvent((e) => ref.current(e))
    const off2 = client.stream.onResync(() => ref.current(null))
    return () => {
      off1()
      off2()
    }
  }, [client])
}

export function useConnection(): ConnectionState {
  const client = useClient()
  const [s, setS] = useState<ConnectionState>(client.stream.state())
  useEffect(() => client.stream.onState(setS), [client])
  return s
}

/** Calls `fn` each time the live connection is back (also the first time it opens). */
export function useReconnect(fn: () => void): void {
  const client = useClient()
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => client.stream.onState((s) => s === 'open' && ref.current()), [client])
}

/** How soon a read that could not reach the server is tried again while the live connection says it is there. */
const RETRY_MS = 3_000

export interface Query<T> {
  data: T | undefined
  error: string | null
  /** the protocol error code of the last failure (unauthorized: the device token stopped working) */
  errorCode: string | null
  loading: boolean
  reload: () => void
}

/**
 * A read command. `key` changes refetch; `reload()` refetches on demand (events, resync). A read that did not reach
 * the server is repeated once the connection is back: the replayed events alone would leave its error on screen.
 */
export function useQuery<N extends CommandName>(name: N, args: ArgsIn<N> | null, key: string = JSON.stringify(args)): Query<ResultOf<N>> {
  const client = useClient()
  const [data, setData] = useState<ResultOf<N> | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [loading, setLoading] = useState(args !== null)
  const [tick, setTick] = useState(0)
  const argsRef = useRef(args)
  argsRef.current = args
  useEffect(() => {
    const a = argsRef.current
    if (a === null) return
    let live = true
    setLoading(true)
    client.cmd(name, a).then(
      (r) => {
        if (!live) return
        if (r.status === 'ok') {
          setData(r.result)
          setError(null)
          setErrorCode(null)
        } else setError('waiting for approval')
        setLoading(false)
      },
      (e: unknown) => {
        if (!live) return
        setError(errorText(e))
        setErrorCode(PrincipiaError.from(e).code)
        setLoading(false)
      },
    )
    return () => {
      live = false
    }
  }, [client, name, key, tick])
  const reload = useCallback(() => setTick((t) => t + 1), [])
  const unreached = errorCode === 'unavailable'
  useReconnect(() => unreached && reload())
  useEffect(() => {
    if (!unreached || loading) return
    const t = setTimeout(() => client.stream.state() === 'open' && reload(), RETRY_MS)
    return () => clearTimeout(t)
  }, [client, unreached, loading, reload])
  return { data, error, errorCode, loading, reload }
}

export interface Action {
  /**
   * Runs a mutating command for one user intent. The intent's idempotency key is made on the first try and reused
   * on every retry until the call succeeds or fails for good, so a double tap or a retry after a dropped
   * connection never does the thing twice.
   */
  run<N extends CommandName>(intent: string, name: N, args: ArgsIn<N>): Promise<CmdOutcome<N> | null>
  busy: (intent: string) => boolean
  error: string | null
  /** the protocol error code of the last failure (conflict, invalid_args, …) */
  errorCode: string | null
  clearError: () => void
}

export function useAction(): Action {
  const client = useClient()
  const keys = useRef(new Map<string, string>())
  const [busySet, setBusySet] = useState<ReadonlySet<string>>(new Set())
  const inflight = useRef(new Set<string>())
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)

  const setBusy = (intent: string, on: boolean) => {
    if (on) inflight.current.add(intent)
    else inflight.current.delete(intent)
    setBusySet(new Set(inflight.current))
  }

  const run = useCallback(
    async <N extends CommandName>(intent: string, name: N, args: ArgsIn<N>): Promise<CmdOutcome<N> | null> => {
      if (inflight.current.has(intent)) return null
      let key = keys.current.get(intent)
      if (!key) {
        key = newIdempotencyKey()
        keys.current.set(intent, key)
      }
      setBusy(intent, true)
      setError(null)
      setErrorCode(null)
      try {
        const r = await client.cmd(name, args, { idempotencyKey: key })
        keys.current.delete(intent)
        return r
      } catch (e) {
        const pe = PrincipiaError.from(e)
        if (!isRetryable(pe.code)) keys.current.delete(intent)
        setError(errorText(pe))
        setErrorCode(pe.code)
        return null
      } finally {
        setBusy(intent, false)
      }
    },
    [client],
  )
  return { run, busy: (i) => busySet.has(i), error, errorCode, clearError: () => (setError(null), setErrorCode(null)) }
}

/** Hash routes: #/inbox, #/agents, #/agents/<id>, #/projects, #/routines, #/people. */
/** Room for the chat list beside the chat (the CSS breakpoint of the fixed sidebar). */
export function useWide(): boolean {
  const mq = () => globalThis.matchMedia?.('(min-width: 900px)')
  const [wide, setWide] = useState(() => mq()?.matches ?? false)
  useEffect(() => {
    const m = mq()
    if (!m) return
    const on = () => setWide(m.matches)
    on()
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  return wide
}

export function useRoute(): [string[], (path: string) => void] {
  const read = () => (globalThis.location?.hash ?? '').replace(/^#\/?/, '').split('/').filter(Boolean)
  const [parts, setParts] = useState(read)
  useEffect(() => {
    const on = () => setParts(read())
    globalThis.addEventListener('hashchange', on)
    return () => globalThis.removeEventListener('hashchange', on)
  }, [])
  const go = useCallback((path: string) => {
    globalThis.location.hash = `#/${path}`
  }, [])
  return [parts, go]
}

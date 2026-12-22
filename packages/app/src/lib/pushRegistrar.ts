/**
 * When the phone registers its push token: once when a session starts (launch or right after pairing), and again on
 * each reconnect while the last try failed (the server or relay was not reachable yet). One try at a time; a token
 * that registered, or a person who said no, is left alone until the next launch.
 */
export type PushTry = 'registered' | 'denied' | 'unavailable' | 'error'

export interface PushRegistrar {
  /** the session started */
  start(): void
  /** the event stream says whether it is connected */
  onConnected(connected: boolean): void
}

export function pushRegistrar(register: () => Promise<PushTry>, report: (s: PushTry) => void): PushRegistrar {
  let last: PushTry | null = null
  let busy = false
  const run = () => {
    if (busy) return
    busy = true
    register()
      .catch((): PushTry => 'error')
      .then((s) => {
        last = s
        busy = false
        report(s)
      })
  }
  return {
    start: run,
    onConnected(connected) {
      if (connected && last === 'error') run()
    },
  }
}

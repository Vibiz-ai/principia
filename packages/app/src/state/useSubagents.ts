/** An agent's subagents: loaded on open, on its news and when the app or the connection is back; every 3 s while some run. */
import { PrincipiaError } from '@principia/protocol'
import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'
import { POLL_MS, shouldPoll, type Subagents } from '../lib/subagents.ts'
import { useReady } from './session.tsx'

const LIMIT = 100

export function useSubagents(agentId: string, said: number) {
  const { client, stream, resyncs, connected } = useReady()
  const [data, setData] = useState<Subagents | null>(null)
  const [supported, setSupported] = useState(true)
  const [foreground, setForeground] = useState(AppState.currentState !== 'background')
  const [focused, setFocused] = useState(true)
  const fetching = useRef(false)
  const again = useRef(false)
  /** the server does not know the command: not asked again until the next connection */
  const unknown = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => void (alive.current = false)
  }, [])

  const load = useCallback(async () => {
    if (unknown.current) return
    // one at a time; news that comes during a load is loaded right after it
    if (fetching.current) {
      again.current = true
      return
    }
    fetching.current = true
    try {
      do {
        again.current = false
        const d = await client.cmd('agent.subagents', { agentId, limit: LIMIT })
        if (!alive.current) return
        setData(d)
        setSupported(true)
      } while (again.current)
    } catch (e) {
      if (!alive.current) return
      // anything else keeps what is shown: the next load corrects it
      if (e instanceof PrincipiaError && e.code === 'unknown_command') {
        unknown.current = true
        setData(null)
        setSupported(false)
      }
    } finally {
      fetching.current = false
    }
  }, [client, agentId])

  useEffect(() => {
    unknown.current = false
    void load()
  }, [load, resyncs, connected])
  useEffect(() => stream.on(['agent'], (b) => void (b.type === 'agent.updated' && b.agent.id === agentId && load())), [stream, agentId, load])
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      setForeground(st === 'active')
      if (st === 'active') void load()
    })
    return () => sub.remove()
  }, [load])
  useFocusEffect(
    useCallback(() => {
      setFocused(true)
      void load()
      return () => setFocused(false)
    }, [load]),
  )

  const poll = shouldPoll({ running: data?.running ?? null, said, foreground, focused, connected, supported })
  useEffect(() => {
    if (!poll) return
    const t = setInterval(() => void load(), POLL_MS)
    return () => clearInterval(t)
  }, [poll, load])

  // the only clock: it lives here, in the strip, so the messages above are not drawn again
  const ticking = (data?.running ?? 0) > 0 && foreground && focused
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [ticking])

  return { data, now }
}

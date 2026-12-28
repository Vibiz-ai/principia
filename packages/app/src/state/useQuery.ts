/** Load on mount, on screen focus, on matching events (debounced), on resync and when the connection is back. */
import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useReady } from './session.tsx'

export function useQuery<T>(load: () => Promise<T>, topics: string[], deps: unknown[] = []) {
  const { stream, resyncs, connected } = useReady()
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const loadRef = useRef(load)
  loadRef.current = load
  const seq = useRef(0)

  const reload = useCallback(async () => {
    const my = ++seq.current
    setLoading(true)
    try {
      const v = await loadRef.current()
      if (my === seq.current) {
        setData(v)
        setError(null)
      }
    } catch (e) {
      if (my === seq.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (my === seq.current) setLoading(false)
    }
  }, [])

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => void reload(), [reload, resyncs, ...deps])
  useFocusEffect(
    useCallback(() => {
      void reload()
    }, [reload]),
  )
  // what failed to load while offline is loaded once we are back
  const was = useRef(connected)
  useEffect(() => {
    if (connected && !was.current) void reload()
    was.current = connected
  }, [connected, reload])
  const topicKey = topics.join(',')
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null
    const off = stream.on(topicKey.split(','), () => {
      if (t) clearTimeout(t)
      t = setTimeout(() => void reload(), 250)
    })
    return () => {
      off()
      if (t) clearTimeout(t)
    }
  }, [stream, topicKey, reload])

  return { data, error, loading, reload }
}

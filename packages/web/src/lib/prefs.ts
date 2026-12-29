/** Choices kept on this device. */
import { useCallback, useEffect, useState } from 'react'

/** How a running chat opens: the messages (the default), or the agent's own terminal. */
export type ChatView = 'terminal' | 'chat'
const KEY = 'principia.chatView.2'
const CHANGED = 'principia:chat-view'

const load = (): ChatView => {
  try {
    return localStorage.getItem(KEY) === 'terminal' ? 'terminal' : 'chat'
  } catch {
    return 'chat'
  }
}

export function useChatView(): [ChatView, (v: ChatView) => void] {
  const [view, setView] = useState(load)
  useEffect(() => {
    const on = () => setView(load())
    globalThis.addEventListener(CHANGED, on)
    return () => globalThis.removeEventListener(CHANGED, on)
  }, [])
  const save = useCallback((v: ChatView) => {
    try {
      localStorage.setItem(KEY, v)
    } catch {
      // private window: nothing to keep it in
    }
    globalThis.dispatchEvent(new Event(CHANGED))
  }, [])
  return [view, save]
}

import { useEffect, useRef, useState, type ComponentRef } from 'react'
import { ScrollView, Text } from 'react-native'
import { Screen } from '../lib/vt.ts'
import { useReady } from '../state/session.tsx'
import { s } from './kit.tsx'
import { colors } from './theme.ts'

const MAX_LINES = 500

/** The agent's live terminal, read-only (the phone never writes to a PTY). */
export function TerminalView({ agentId }: { agentId: string }) {
  const { stream, connected } = useReady()
  const screen = useRef(new Screen())
  const [lines, setLines] = useState<string[]>([])
  const [exited, setExited] = useState<number | null | undefined>(undefined)
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null)

  useEffect(() => {
    screen.current = new Screen()
    setLines([])
    setExited(undefined)
    let frame: ReturnType<typeof setTimeout> | null = null
    const flush = () => {
      frame = null
      setLines(screen.current.lines().slice(-MAX_LINES))
    }
    const off = stream.watchTerminal(agentId, (c) => {
      if ('exit' in c) return setExited(c.code)
      if ('size' in c) {
        // the PTY's real size (sent before the replay, and on every resize): the CLI redraws for it
        if (c.size.cols !== screen.current.cols || c.size.rows !== screen.current.rows) screen.current = new Screen({ cols: c.size.cols, rows: c.size.rows })
        return
      }
      screen.current.write(c.data)
      // repaint at most ~10 times a second, however chatty the PTY is
      if (!frame) frame = setTimeout(flush, 100)
    })
    return () => {
      off()
      if (frame) clearTimeout(frame)
    }
  }, [agentId, stream])

  return (
    <ScrollView ref={scroll} style={{ flex: 1, backgroundColor: colors.terminalBg }} onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}>
      <ScrollView horizontal contentContainerStyle={{ padding: 8 }}>
        <Text style={[s.mono, { color: colors.terminalText }]} selectable>
          {lines.length ? lines.join('\n') : connected ? 'Waiting for output…' : 'Offline: reconnecting…'}
          {exited !== undefined ? `\n\n[process exited${exited === null ? '' : ` with code ${exited}`}]` : ''}
        </Text>
      </ScrollView>
    </ScrollView>
  )
}

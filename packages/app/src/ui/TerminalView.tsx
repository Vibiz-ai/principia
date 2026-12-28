import { memo, useEffect, useRef, useState, type ComponentRef } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { Screen, tooDark, type Run } from '../lib/vt.ts'
import { useReady } from '../state/session.tsx'
import { colors, fonts } from './theme.ts'

const MAX_LINES = 400
const FONT = 11
const LINE = 15
const PAD = 8

function look(r: Run) {
  if (r.inverse) return { color: r.bg ?? colors.terminalBg, backgroundColor: r.color ?? colors.terminalText }
  if (r.bg) return { color: r.color ?? colors.terminalText, backgroundColor: r.bg }
  if (r.color && !tooDark(r.color)) return { color: r.color }
  return r.dim ? { color: colors.muted } : {}
}

const Line = memo(
  function Line({ runs }: { runs: Run[] }) {
    return (
      <Text style={{ fontFamily: fonts.mono, fontSize: FONT, lineHeight: LINE, height: LINE, color: colors.terminalText }} numberOfLines={1} ellipsizeMode="clip" allowFontScaling={false}>
        {runs.map((r, i) => (
          <Text
            key={i}
            style={{
              ...look(r),
              ...(r.bold ? { fontWeight: '700' } : {}),
            }}
          >
            {r.text}
          </Text>
        ))}
      </Text>
    )
  },
  (a, b) => a.runs === b.runs || JSON.stringify(a.runs) === JSON.stringify(b.runs),
)

/**
 * The agent's live terminal, drawn to fit the phone: while it is open the phone holds the terminal and sets its size
 * (a Mac that comes to the front takes it back). Typing goes through the message box and the keys under it.
 */
export function TerminalView({ agentId, take }: { agentId: string; take: () => Promise<void> }) {
  const { stream, connected } = useReady()
  const screen = useRef(new Screen())
  const [lines, setLines] = useState<Run[][]>([])
  const [exited, setExited] = useState<number | null | undefined>(undefined)
  const [char, setChar] = useState(0)
  const [box, setBox] = useState<{ w: number; h: number } | null>(null)
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null)
  /** follow the newest line, unless the reader scrolled up */
  const follow = useRef(true)

  useEffect(() => {
    screen.current = new Screen()
    setLines([])
    setExited(undefined)
    let frame: ReturnType<typeof setTimeout> | null = null
    const flush = () => {
      frame = null
      setLines(screen.current.styled(MAX_LINES))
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

  const cols = box && char ? Math.max(20, Math.floor((box.w - PAD * 2) / char)) : 0
  const rows = box ? Math.max(10, Math.floor((box.h - PAD * 2) / LINE)) : 0
  const takeRef = useRef(take)
  takeRef.current = take
  useEffect(() => {
    if (!connected || !cols || !rows) return
    // the keyboard slides: one resize when it has settled
    const t = setTimeout(() => {
      takeRef
        .current()
        .then(() => stream.termResize(agentId, cols, rows))
        // still readable at whatever size it has
        .catch(() => undefined)
    }, 300)
    return () => clearTimeout(t)
  }, [agentId, stream, connected, cols, rows])

  return (
    <View style={{ flex: 1, backgroundColor: colors.terminalBg }} onLayout={(e) => setBox({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })}>
      <Text
        style={{ position: 'absolute', opacity: 0, fontFamily: fonts.mono, fontSize: FONT }}
        allowFontScaling={false}
        accessibilityElementsHidden
        importantForAccessibility="no"
        onLayout={(e) => setChar(e.nativeEvent.layout.width / 20)}
      >
        {'0'.repeat(20)}
      </Text>
      <ScrollView
        ref={scroll}
        style={{ flex: 1 }}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={32}
        onScrollBeginDrag={() => (follow.current = false)}
        onScroll={(e) => {
          const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent
          if (contentSize.height - contentOffset.y - layoutMeasurement.height < 40) follow.current = true
        }}
        onContentSizeChange={() => follow.current && scroll.current?.scrollToEnd({ animated: false })}
        onLayout={() => follow.current && scroll.current?.scrollToEnd({ animated: false })}
      >
        <ScrollView horizontal contentContainerStyle={{ padding: PAD }}>
          <View>
            {lines.length ? (
              lines.map((runs, i) => <Line key={i} runs={runs} />)
            ) : (
              <Text style={{ fontFamily: fonts.mono, fontSize: FONT, color: colors.muted }}>{connected ? 'Waiting for output…' : 'Offline: reconnecting…'}</Text>
            )}
            {exited !== undefined ? <Text style={{ fontFamily: fonts.mono, fontSize: FONT, color: colors.muted, marginTop: LINE }}>{`[process ended${exited === null ? '' : `, code ${exited}`}]`}</Text> : null}
          </View>
        </ScrollView>
      </ScrollView>
    </View>
  )
}

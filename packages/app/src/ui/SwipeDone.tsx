/**
 * Drag a row to the left: "Done" shows behind it. All the way does it, halfway leaves the button open to tap.
 * The list must not scroll while a row is dragged, so the row says when that starts and ends.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Animated, PanResponder, Pressable, Text, View } from 'react-native'
import { OPEN, swipeEnd, swipeTaken } from '../lib/swipe.ts'
import { colors } from './theme.ts'

export function SwipeDone({ name, onDone, onDragging, children }: { name: string; onDone: () => void; onDragging: (on: boolean) => void; children: ReactNode }) {
  const x = useRef(new Animated.Value(0)).current
  const from = useRef(0)
  const width = useRef(360)
  const [open, setOpen] = useState(false)
  const cb = useRef({ onDone, onDragging })
  cb.current = { onDone, onDragging }

  const settle = useMemo(
    () => (to: number, then?: () => void) => {
      from.current = to
      setOpen(to !== 0)
      Animated.timing(x, { toValue: to, duration: 170, useNativeDriver: true }).start(({ finished }) => finished && then?.())
    },
    [x],
  )
  const finish = useMemo(() => () => settle(-width.current, () => cb.current.onDone()), [settle])

  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_e, g) => swipeTaken(g.dx, g.dy, from.current !== 0),
        onMoveShouldSetPanResponderCapture: (_e, g) => swipeTaken(g.dx, g.dy, from.current !== 0),
        onPanResponderGrant: () => cb.current.onDragging(true),
        onPanResponderMove: (_e, g) => x.setValue(Math.min(0, from.current + g.dx)),
        onPanResponderTerminationRequest: () => false,
        onPanResponderRelease: (_e, g) => {
          cb.current.onDragging(false)
          const end = swipeEnd(from.current + g.dx, g.vx, width.current)
          if (end === 'done') finish()
          else settle(end === 'open' ? -OPEN : 0)
        },
        onPanResponderTerminate: () => {
          cb.current.onDragging(false)
          settle(0)
        },
      }),
    [x, settle, finish],
  )

  return (
    <View
      onLayout={(e) => (width.current = e.nativeEvent.layout.width)}
      style={{ overflow: 'hidden' }}
      accessibilityActions={[{ name: 'done', label: 'Done' }]}
      onAccessibilityAction={(e) => e.nativeEvent.actionName === 'done' && onDone()}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Done: ${name}`}
        accessibilityElementsHidden={!open}
        importantForAccessibility={open ? 'yes' : 'no-hide-descendants'}
        onPress={finish}
        style={{ position: 'absolute', left: 0, right: 0, top: 4, bottom: 4, borderRadius: 16, backgroundColor: colors.ok, justifyContent: 'center', alignItems: 'flex-end' }}
      >
        <Text style={{ width: OPEN, textAlign: 'center', fontSize: 15, fontWeight: '600', color: colors.bg }}>Done</Text>
      </Pressable>
      <Animated.View {...pan.panHandlers} style={{ backgroundColor: colors.bg, transform: [{ translateX: x }] }}>
        {children}
        {open ? <Pressable accessibilityLabel="Close" onPress={() => settle(0)} style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 }} /> : null}
      </Animated.View>
    </View>
  )
}

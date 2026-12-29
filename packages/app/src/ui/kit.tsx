import { STATUS_COLOR, type ChatStatus } from '@principia/link/status'
import { useEffect, useRef, type ReactNode } from 'react'
import { ActivityIndicator, Animated, Easing, Image, Pressable, StyleSheet, Text, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native'
import Svg, { Circle, Path } from 'react-native-svg'
import { colors, fonts } from './theme.ts'

/** primary: white pill with black text; secondary: glass; danger: rose text on glass. */
export function Button(p: { title: string; onPress: () => void; kind?: 'primary' | 'secondary' | 'danger'; busy?: boolean; disabled?: boolean; style?: StyleProp<ViewStyle>; small?: boolean }) {
  const kind = p.kind ?? 'primary'
  const primary = kind === 'primary'
  const fg = primary ? colors.bg : kind === 'danger' ? colors.fail : colors.ink
  const off = p.disabled || p.busy
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!off, busy: !!p.busy }}
      onPress={off ? undefined : p.onPress}
      style={({ pressed }) => [
        s.button,
        p.small && s.buttonSmall,
        primary ? { backgroundColor: colors.ink } : { backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine },
        { opacity: off && !p.busy ? 0.45 : pressed ? 0.75 : 1 },
        p.style,
      ]}
    >
      {p.busy ? <ActivityIndicator color={fg} /> : <Text style={[s.buttonText, p.small && { fontSize: 14 }, { color: fg }]}>{p.title}</Text>}
    </Pressable>
  )
}

/** Round glass button for icons (44pt target). */
export function IconButton(p: { label: string; onPress: () => void; children: ReactNode; filled?: boolean; size?: number }) {
  const size = p.size ?? 44
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={p.label}
      hitSlop={4}
      onPress={p.onPress}
      style={({ pressed }) => [
        { width: size, height: size, borderRadius: size / 2, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.7 : 1 },
        p.filled ? { backgroundColor: colors.ink } : { backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine },
      ]}
    >
      {p.children}
    </Pressable>
  )
}

/** v1's square status tile; running ones pulse. */
export function Tile({ color, running, size = 8 }: { color: string; running?: boolean; size?: number }) {
  const o = useRef(new Animated.Value(1)).current
  useEffect(() => {
    if (!running) {
      o.setValue(1)
      return
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(o, { toValue: 0.3, duration: 800, useNativeDriver: true }),
        Animated.timing(o, { toValue: 1, duration: 800, useNativeDriver: true }),
      ]),
    )
    loop.start()
    return () => loop.stop()
  }, [running, o])
  return <Animated.View style={{ width: size, height: size, backgroundColor: color, opacity: o }} />
}

/** A chat's status: a turning ring while it works, a question bubble when it needs you, a check when it is done. */
export function StatusIcon({ status, size = 16 }: { status: ChatStatus; size?: number }) {
  const turn = useRef(new Animated.Value(0)).current
  const running = status === 'working'
  useEffect(() => {
    if (!running) return
    turn.setValue(0)
    const loop = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 900, easing: Easing.linear, useNativeDriver: true }))
    loop.start()
    return () => loop.stop()
  }, [running, turn])
  return (
    <Animated.View style={{ width: size, height: size, transform: running ? [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] : [] }}>
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={STATUS_COLOR[status]} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
        {status === 'reply' ? (
          <Path d="M7.9 20A9 9 0 1 0 4 16.1L2.5 21.5zM9.2 9.2a2.9 2.9 0 0 1 5.6 1c0 1.9-2.8 2.6-2.8 2.6M12 16.4h.01" />
        ) : (
          <>
            <Circle cx="12" cy="12" r="9" opacity={running ? 0.25 : 1} />
            <Path d={running ? 'M12 3a9 9 0 0 1 9 9' : status === 'done' ? 'M8.3 12.3l2.6 2.6 4.8-5.2' : status === 'failed' ? 'M12 7.5v5M12 16.2h.01' : 'M8.5 12h7'} />
          </>
        )}
      </Svg>
    </Animated.View>
  )
}

/** Round monogram with the status in its corner: an agent as a contact. */
export function Avatar({ name, status, size = 44, image }: { name: string; status?: ChatStatus; size?: number; image?: string | null }) {
  const letter = (name.trim()[0] ?? '?').toUpperCase()
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 1, borderColor: 'rgba(255,255,255,0.22)', alignItems: 'center', justifyContent: 'center' }}>
      {image ? (
        <Image source={{ uri: image }} accessibilityIgnoresInvertColors style={{ width: size - 2, height: size - 2, borderRadius: (size - 2) / 2 }} />
      ) : (
        <Text style={{ fontFamily: fonts.display, fontSize: Math.round(size * 0.38), color: colors.soft }}>{letter}</Text>
      )}
      {status ? (
        <View style={{ position: 'absolute', right: -5, bottom: -4, padding: 2, borderRadius: 10, backgroundColor: colors.bg }}>
          <StatusIcon status={status} />
        </View>
      ) : null}
    </View>
  )
}

/** Cinzel small-caps label with a rule that fades out. */
export function Kicker({ text, style }: { text: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 14, paddingBottom: 4 }, style]}>
      <Text style={s.kicker}>{text.toUpperCase()}</Text>
      <View style={{ flex: 1, height: 1, backgroundColor: 'rgba(255,255,255,0.10)' }} />
    </View>
  )
}

export function Title({ children, style }: { children: ReactNode; style?: StyleProp<TextStyle> }) {
  return (
    <Text accessibilityRole="header" style={[s.display, style]}>
      {children}
    </Text>
  )
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[s.card, style]}>{children}</View>
}

export function Empty({ text }: { text: string }) {
  return <Text style={s.empty}>{text}</Text>
}

export function ErrorLine({ text }: { text: string | null }) {
  return text ? <Text style={s.error}>{text}</Text> : null
}

/** A row of choices, the chosen one a white pill. */
export function Segments<T extends string>({ value, options, onChange, label }: { value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void; label: string }) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: 'row', padding: 4, gap: 4, borderRadius: 22, backgroundColor: 'rgba(0,0,0,0.3)' }}>
      {options.map((o) => {
        const on = o.value === value
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityState={{ checked: on }}
            onPress={() => onChange(o.value)}
            style={{ flex: 1, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', backgroundColor: on ? colors.ink : 'transparent' }}
          >
            <Text style={{ fontSize: 14, fontWeight: on ? '600' : '500', color: on ? colors.bg : colors.soft }}>{o.label}</Text>
          </Pressable>
        )
      })}
    </View>
  )
}

/** A choice chip (white when chosen). */
export function Chip({ label, on, onPress }: { label: string; on?: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: !!on }}
      onPress={onPress}
      style={{ height: 38, minWidth: 44, paddingHorizontal: 14, borderRadius: 19, alignItems: 'center', justifyContent: 'center', ...(on ? { backgroundColor: colors.ink } : { backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine }) }}
    >
      <Text style={{ fontSize: 14, fontWeight: on ? '600' : '500', color: on ? colors.bg : colors.soft }}>{label}</Text>
    </Pressable>
  )
}

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  button: { paddingVertical: 12, paddingHorizontal: 20, borderRadius: 999, alignItems: 'center', justifyContent: 'center', minHeight: 50 },
  buttonSmall: { minHeight: 36, paddingVertical: 6, paddingHorizontal: 14 },
  buttonText: { fontSize: 16, fontWeight: '600' },
  card: { backgroundColor: 'rgba(255,255,255,0.06)', borderRadius: 22, padding: 16, marginHorizontal: 16, marginTop: 12, borderWidth: 1, borderColor: colors.glassLine },
  display: { fontFamily: fonts.display, fontSize: 28, color: colors.ink },
  kicker: { fontFamily: fonts.display, fontSize: 11, letterSpacing: 2.6, color: colors.muted },
  title: { fontSize: 16, fontWeight: '600', color: colors.ink },
  body: { fontSize: 15, lineHeight: 22, color: colors.ink, marginTop: 4 },
  muted: { fontSize: 13, color: colors.muted },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  empty: { textAlign: 'center', color: colors.muted, marginTop: 48, fontSize: 15 },
  error: { color: colors.fail, marginHorizontal: 16, marginVertical: 8 },
  mono: { fontFamily: fonts.mono, fontSize: 12, color: colors.soft },
  input: { minHeight: 44, paddingHorizontal: 14, borderRadius: 22, borderWidth: 1, borderColor: colors.glassLine, backgroundColor: 'rgba(0,0,0,0.25)', color: colors.ink, fontSize: 16 },
})

import type { AgentState } from '@principia/protocol'
import type { ReactNode } from 'react'
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'
import { colors, STATE_COLOR, STATE_LABEL } from './theme.ts'

export function Button(p: { title: string; onPress: () => void; kind?: 'primary' | 'secondary' | 'danger'; busy?: boolean; disabled?: boolean; style?: StyleProp<ViewStyle> }) {
  const kind = p.kind ?? 'primary'
  const bg = kind === 'primary' ? colors.brand : kind === 'danger' ? colors.danger : colors.card
  const fg = kind === 'secondary' ? colors.text : '#FFFFFF'
  const off = p.disabled || p.busy
  return (
    <Pressable
      accessibilityRole="button"
      onPress={off ? undefined : p.onPress}
      style={({ pressed }) => [s.button, { backgroundColor: bg, opacity: off ? 0.5 : pressed ? 0.8 : 1 }, kind === 'secondary' && s.buttonBorder, p.style]}
    >
      {p.busy ? <ActivityIndicator color={fg} /> : <Text style={[s.buttonText, { color: fg }]}>{p.title}</Text>}
    </Pressable>
  )
}

export function StateBadge({ state }: { state: AgentState }) {
  return (
    <View style={[s.badge, { backgroundColor: STATE_COLOR[state] }]}>
      <Text style={s.badgeText}>{STATE_LABEL[state]}</Text>
    </View>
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

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  button: { paddingVertical: 12, paddingHorizontal: 16, borderRadius: 10, alignItems: 'center', justifyContent: 'center', minHeight: 44 },
  buttonBorder: { borderWidth: 1, borderColor: colors.border },
  buttonText: { fontSize: 16, fontWeight: '600' },
  badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, alignSelf: 'flex-start' },
  badgeText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
  card: { backgroundColor: colors.card, borderRadius: 12, padding: 14, marginHorizontal: 12, marginTop: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  title: { fontSize: 16, fontWeight: '600', color: colors.text },
  body: { fontSize: 14, color: colors.text, marginTop: 4 },
  muted: { fontSize: 13, color: colors.muted },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  empty: { textAlign: 'center', color: colors.muted, marginTop: 48, fontSize: 15 },
  error: { color: colors.danger, margin: 12 },
  mono: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 12 },
})

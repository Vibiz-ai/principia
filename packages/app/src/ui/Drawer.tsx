/** The side drawer (OpenBot's shape): the server on top, then the places, Settings at the bottom. */
import { router, usePathname } from 'expo-router'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Animated, Modal, Pressable, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useSession } from '../state/session.tsx'
import { ArchMark, BookIcon, CalendarIcon, FolderIcon, GearIcon, HistoryIcon, HomeIcon, KeyIcon } from './icons.tsx'
import { Tile } from './kit.tsx'
import { colors, fonts } from './theme.ts'

const Ctx = createContext<{ open: () => void }>({ open: () => {} })
export const useDrawer = () => useContext(Ctx)

const WIDTH = 318

export function DrawerProvider({ children }: { children: ReactNode }) {
  const [visible, setVisible] = useState(false)
  const x = useRef(new Animated.Value(-WIDTH)).current
  const open = useCallback(() => setVisible(true), [])
  useEffect(() => {
    if (visible) Animated.timing(x, { toValue: 0, duration: 220, useNativeDriver: true }).start()
  }, [visible, x])
  const close = useCallback(
    (then?: () => void) => {
      Animated.timing(x, { toValue: -WIDTH, duration: 180, useNativeDriver: true }).start(() => {
        setVisible(false)
        then?.()
      })
    },
    [x],
  )
  const api = useMemo(() => ({ open }), [open])
  return (
    <Ctx.Provider value={api}>
      {children}
      <Modal visible={visible} transparent animationType="none" onRequestClose={() => close()}>
        <Pressable accessibilityLabel="Close menu" style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' }} onPress={() => close()} />
        <Animated.View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: WIDTH, transform: [{ translateX: x }] }}>
          {visible ? <DrawerContent go={(href) => close(() => router.navigate(href as never))} /> : null}
        </Animated.View>
      </Modal>
    </Ctx.Provider>
  )
}

function DrawerContent({ go }: { go: (href: string) => void }) {
  const insets = useSafeAreaInsets()
  const { state, connected } = useSession()
  const path = usePathname()
  if (state.status !== 'ready') return null
  const via = state.client.transport.kind === 'relay' ? 'via relay' : 'via Tailscale'
  const item = (href: string, label: string, icon: ReactNode) => {
    const active = path === href
    return (
      <Pressable
        key={href}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        onPress={() => go(href)}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 50, paddingHorizontal: 12, borderRadius: 14, backgroundColor: active ? 'rgba(255,255,255,0.07)' : pressed ? 'rgba(255,255,255,0.04)' : 'transparent' })}
      >
        {icon}
        <Text style={{ flex: 1, fontSize: 16, fontWeight: '500', color: colors.ink }}>{label}</Text>
      </Pressable>
    )
  }
  return (
    <View style={{ flex: 1, backgroundColor: colors.panel, borderRightWidth: 1, borderColor: colors.glassLine, paddingTop: insets.top + 12, paddingBottom: insets.bottom + 16, paddingHorizontal: 14, gap: 4 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingBottom: 18 }}>
        <ArchMark size={30} />
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ fontFamily: fonts.display, fontSize: 19, color: colors.ink }} numberOfLines={1}>
            {state.pairing.serverName}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Tile color={connected ? colors.ok : colors.fail} size={7} />
            <Text style={{ fontSize: 12, color: colors.muted }}>{connected ? `Online · ${via}` : 'Offline · reconnecting'}</Text>
          </View>
        </View>
      </View>
      {item('/', 'Chats', <HomeIcon size={20} />)}
      {item('/library', 'Library', <BookIcon size={20} />)}
      {item('/sessions', 'Sessions', <HistoryIcon size={20} />)}
      {item('/schedule', 'Schedule', <CalendarIcon size={20} />)}
      {item('/projects', 'Projects', <FolderIcon size={20} />)}
      {item('/connections', 'Connections', <KeyIcon size={20} />)}
      <View style={{ flex: 1 }} />
      {item('/settings', 'Settings', <GearIcon size={20} />)}
    </View>
  )
}

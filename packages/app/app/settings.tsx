import { useEffect, useState } from 'react'
import { Alert, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { chatView, rememberChatView, type ChatView } from '../src/native/prefs.ts'
import { useReady } from '../src/state/session.tsx'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon } from '../src/ui/icons.tsx'
import { Button, IconButton, Kicker, s, Segments } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { colors } from '../src/ui/theme.ts'

function Settings() {
  const { pairing, client, connected, push, unpair } = useReady()
  const insets = useSafeAreaInsets()
  const drawer = useDrawer()
  const [view, setView] = useState<ChatView>('terminal')
  useEffect(() => void chatView().then(setView), [])
  const confirmUnpair = () =>
    Alert.alert('Unpair this phone?', 'The VM revokes this phone’s keys. You can pair again with a new code.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Unpair', style: 'destructive', onPress: () => void unpair() },
    ])
  const rows: Array<[string, string]> = [
    ['VM', pairing.serverName],
    ['Connection', `${connected ? 'Online' : 'Offline'} · ${client.transport.kind === 'relay' ? 'relay, end-to-end encrypted' : 'Tailscale'}`],
    ['This phone', pairing.deviceName],
    ['Notifications', push ?? 'not set up'],
    ['Paired', new Date(pairing.pairedAt).toLocaleString()],
    ['Id', pairing.serverId],
    ['Device id', pairing.deviceId],
    ['Relay', pairing.relayUrl ?? 'none'],
    ['Tailscale', pairing.tailnetUrl ?? 'none'],
  ]
  return (
    <View style={[s.screen, { paddingTop: insets.top }]}>
      <View style={{ flexDirection: 'row', paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 }}>
        <IconButton label="Open menu" onPress={drawer.open}>
          <MenuIcon size={20} />
        </IconButton>
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 32 }}>
        <Text accessibilityRole="header" style={s.display}>
          Settings
        </Text>
        <Kicker text="Chats open as" />
        <Segments
          label="Chats open as"
          value={view}
          onChange={(v) => (setView(v), void rememberChatView(v))}
          options={[
            { value: 'terminal', label: 'Terminal' },
            { value: 'chat', label: 'Chat' },
          ]}
        />
        <Text style={[s.muted, { marginTop: 8 }]}>The button at the top of a chat switches just that one.</Text>
        <Kicker text="This phone" />
        {rows.map(([k, v]) => (
          <View key={k} style={{ paddingVertical: 10, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)', gap: 3 }}>
            <Text style={s.muted}>{k}</Text>
            <Text style={{ fontSize: 15, color: colors.ink }} selectable>
              {v}
            </Text>
          </View>
        ))}
        <Text style={[s.muted, { marginTop: 14, lineHeight: 19 }]}>Notifications carry no content: they only say something needs you. The app shows what.</Text>
        <Button title="Unpair this phone" kind="danger" onPress={confirmUnpair} style={{ marginTop: 24 }} />
      </ScrollView>
    </View>
  )
}

export default paired(Settings)

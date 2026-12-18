import { Alert, ScrollView, Text, View } from 'react-native'
import { useReady } from '../../src/state/session.tsx'
import { Button, Card, s } from '../../src/ui/kit.tsx'

export default function Settings() {
  const { pairing, client, connected, push, unpair } = useReady()
  const confirmUnpair = () =>
    Alert.alert('Unpair this phone?', 'The server revokes this phone’s keys. You can pair again with a new code.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Unpair', style: 'destructive', onPress: () => void unpair() },
    ])
  const rows: Array<[string, string]> = [
    ['Server', pairing.serverName],
    ['Server id', pairing.serverId],
    ['This phone', `${pairing.deviceName} (${pairing.deviceId})`],
    ['Connection', `${connected ? 'live' : 'offline'} via ${client.transport.kind === 'relay' ? 'relay (end-to-end encrypted)' : 'Tailscale'}`],
    ['Relay', pairing.relayUrl ?? 'none'],
    ['Tailscale', pairing.tailnetUrl ?? 'none'],
    ['Notifications', push ?? 'not set up'],
    ['Paired', new Date(pairing.pairedAt).toLocaleString()],
  ]
  return (
    <ScrollView style={s.screen} contentContainerStyle={{ paddingBottom: 32 }}>
      <Card>
        {rows.map(([k, v]) => (
          <View key={k} style={{ paddingVertical: 6 }}>
            <Text style={s.muted}>{k}</Text>
            <Text style={s.body} selectable>
              {v}
            </Text>
          </View>
        ))}
      </Card>
      <Card>
        <Text style={s.muted}>Notifications carry no content: they only say something needs you. The inbox is the truth.</Text>
      </Card>
      <View style={{ margin: 12 }}>
        <Button title="Unpair this phone" kind="danger" onPress={confirmUnpair} />
      </View>
    </ScrollView>
  )
}

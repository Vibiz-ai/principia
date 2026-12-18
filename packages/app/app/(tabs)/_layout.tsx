import { Redirect, Tabs } from 'expo-router'
import { ActivityIndicator, View } from 'react-native'
import { useSession } from '../../src/state/session.tsx'
import { colors } from '../../src/ui/theme.ts'

export default function TabsLayout() {
  const { state, connected } = useSession()
  if (state.status === 'loading') {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color={colors.brand} />
      </View>
    )
  }
  if (state.status === 'unpaired') return <Redirect href="/pair" />
  const sub = connected ? state.pairing.serverName : `${state.pairing.serverName} (offline)`
  return (
    <Tabs screenOptions={{ tabBarActiveTintColor: colors.brand, headerTintColor: colors.text }}>
      <Tabs.Screen name="index" options={{ title: 'Inbox', headerTitle: `Inbox · ${sub}` }} />
      <Tabs.Screen name="agents" options={{ title: 'Agents' }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
    </Tabs>
  )
}

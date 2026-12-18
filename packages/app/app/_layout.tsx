import '../src/native/polyfill.ts'
import { router, Stack } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { useEffect } from 'react'
import { onNotificationTap } from '../src/native/push.ts'
import { SessionProvider } from '../src/state/session.tsx'
import { colors } from '../src/ui/theme.ts'

export default function RootLayout() {
  // a push carries no content: a tap just opens the inbox
  useEffect(() => onNotificationTap(() => router.navigate('/')), [])
  return (
    <SessionProvider>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerTintColor: colors.brand, contentStyle: { backgroundColor: colors.bg } }}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="pair" options={{ title: 'Pair with your server', headerBackVisible: false }} />
        <Stack.Screen name="agent/[id]" options={{ title: 'Agent' }} />
        <Stack.Screen name="approval/[id]" options={{ title: 'Approval' }} />
      </Stack>
    </SessionProvider>
  )
}

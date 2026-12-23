import '../src/native/polyfill.ts'
import { router, Stack } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { useEffect } from 'react'
import { onNotificationTap } from '../src/native/push.ts'
import { SessionProvider } from '../src/state/session.tsx'
import { DrawerProvider } from '../src/ui/Drawer.tsx'
import { colors } from '../src/ui/theme.ts'

/** One stack, a side drawer (OpenBot-style) instead of tabs; every screen draws its own header. */
export default function RootLayout() {
  // a push carries no content: a tap just opens the chat list
  useEffect(() => onNotificationTap(() => router.navigate('/')), [])
  return (
    <SessionProvider>
      <DrawerProvider>
        <StatusBar style="light" />
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }}>
          <Stack.Screen name="index" />
          <Stack.Screen name="library" />
          <Stack.Screen name="sessions" />
          <Stack.Screen name="session/[key]" />
          <Stack.Screen name="schedule" />
          <Stack.Screen name="projects" />
          <Stack.Screen name="connections" />
          <Stack.Screen name="settings" />
          <Stack.Screen name="agent/[id]" />
          <Stack.Screen name="new" options={{ presentation: 'modal', contentStyle: { backgroundColor: colors.panel } }} />
          <Stack.Screen name="repeat/[id]" options={{ presentation: 'modal', contentStyle: { backgroundColor: colors.panel } }} />
          <Stack.Screen name="approval/[id]" options={{ presentation: 'modal', contentStyle: { backgroundColor: colors.panel } }} />
          <Stack.Screen name="pair" options={{ gestureEnabled: false }} />
        </Stack>
      </DrawerProvider>
    </SessionProvider>
  )
}

/**
 * Push is only a nudge: the relay sends a fixed text with no titles, names or ids, and a tap opens the inbox, which
 * is the truth. The token is the native APNs / FCM one (no Expo push service in the path).
 */
import * as Notifications from 'expo-notifications'
import { Platform } from 'react-native'
import type { PrincipiaClient } from '../lib/client.ts'

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: true }),
})

export type PushStatus = 'registered' | 'denied' | 'unavailable' | 'error'

export async function registerPush(client: PrincipiaClient): Promise<PushStatus> {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return 'unavailable'
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('default', { name: 'Principia', importance: Notifications.AndroidImportance.HIGH })
    }
    let perm = await Notifications.getPermissionsAsync()
    if (!perm.granted) perm = await Notifications.requestPermissionsAsync()
    if (!perm.granted) return 'denied'
    const token = await Notifications.getDevicePushTokenAsync()
    if (typeof token.data !== 'string') return 'unavailable'
    await client.cmd('push.register', { provider: Platform.OS === 'ios' ? 'apns' : 'fcm', token: token.data })
    return 'registered'
  } catch {
    return 'error'
  }
}

/** Calls `open` when the person taps a notification (including the one that launched the app). */
export function onNotificationTap(open: () => void): () => void {
  const last = Notifications.getLastNotificationResponse()
  if (last) open()
  const sub = Notifications.addNotificationResponseReceivedListener(() => open())
  return () => sub.remove()
}

export async function setBadge(n: number): Promise<void> {
  try {
    await Notifications.setBadgeCountAsync(n)
  } catch {}
}

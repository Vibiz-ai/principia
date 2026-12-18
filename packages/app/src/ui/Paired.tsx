import { Redirect } from 'expo-router'
import type { ComponentType } from 'react'
import { ActivityIndicator, View } from 'react-native'
import { useSession } from '../state/session.tsx'
import { colors } from './theme.ts'

/** Screens that need a paired server: a spinner while the session loads, the pairing screen when there is none. */
export function paired<P extends object>(Screen: ComponentType<P>): ComponentType<P> {
  return function PairedScreen(props: P) {
    const { state } = useSession()
    if (state.status === 'loading') {
      return (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg }}>
          <ActivityIndicator color={colors.ink} />
        </View>
      )
    }
    if (state.status === 'unpaired') return <Redirect href="/pair" />
    return <Screen {...props} />
  }
}

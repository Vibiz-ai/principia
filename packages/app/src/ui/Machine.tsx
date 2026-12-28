/** How big the server is and how full, read again every few seconds while on screen. */
import { machineFacts, meters } from '@principia/link/machine'
import { useFocusEffect } from 'expo-router'
import { useCallback } from 'react'
import { Text, View } from 'react-native'
import { useReady } from '../state/session.tsx'
import { useQuery } from '../state/useQuery.ts'
import { ErrorLine, Kicker, s } from './kit.tsx'
import { ago, colors } from './theme.ts'

export function Machine() {
  const { client } = useReady()
  const { data: m, error, reload } = useQuery(() => client.cmd('server.machine', {}), ['server'])
  useFocusEffect(
    useCallback(() => {
      const t = setInterval(() => void reload(), 5000)
      return () => clearInterval(t)
    }, [reload]),
  )
  return (
    <View>
      <Kicker text={m?.cloud ? 'Your VM' : 'Your server'} style={{ paddingTop: 18 }} />
      {m ? null : <ErrorLine text={error && /no command|unknown command/.test(error) ? 'Update Principia on the server to see its size.' : error} />}
      {m ? (
        <>
          {meters(m).map((x) => (
            <View key={x.label} style={{ paddingVertical: 11, gap: 7 }} accessible accessibilityLabel={`${x.label}: ${x.size}${x.detail ? `, ${x.detail}` : ''}`}>
              <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 10 }}>
                <Text style={{ fontSize: 20, fontWeight: '600', color: colors.ink }}>{x.size}</Text>
                <Text style={[s.muted, { flex: 1 }]}>{x.label}</Text>
                {x.detail ? <Text style={[s.muted, { fontVariant: ['tabular-nums'] }]}>{x.detail}</Text> : null}
              </View>
              {x.pct !== null ? (
                <View style={{ height: 4, backgroundColor: colors.glassLine }}>
                  <View style={{ height: 4, width: `${Math.max(1, x.pct)}%`, backgroundColor: x.pct >= 90 ? colors.fail : colors.soft }} />
                </View>
              ) : null}
            </View>
          ))}
          {[...machineFacts(m), ['Running for', ago(m.bootedAt)] as [string, string]].map(([k, v]) => (
            <View key={k} style={{ flexDirection: 'row', gap: 12, paddingVertical: 9, borderTopWidth: 1, borderColor: 'rgba(255,255,255,0.06)' }}>
              <Text style={[s.muted, { width: 90 }]}>{k}</Text>
              <Text style={{ flex: 1, fontSize: 14, lineHeight: 20, color: colors.ink }} selectable>
                {v}
              </Text>
            </View>
          ))}
        </>
      ) : null}
    </View>
  )
}

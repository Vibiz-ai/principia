/** How big the server is and how full, read again every few seconds while on screen. */
import type { VM_SIZES } from '@principia/protocol'
import { machineFacts, meters, RESIZE_NOTE, RESIZING, sizeChoices } from '@principia/link/machine'
import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { Alert, Pressable, Text, View } from 'react-native'
import { useReady } from '../state/session.tsx'
import { useQuery } from '../state/useQuery.ts'
import { Button, ErrorLine, Kicker, s } from './kit.tsx'
import { ago, colors } from './theme.ts'

/** Pick another size for the VM. Not shown when the relay cannot change this VM. */
function VmSize({ zone }: { zone: string | null }) {
  const { client } = useReady()
  const { data, reload } = useQuery(() => client.cmd('server.size', {}).catch(() => ({ vm: null })), ['server'])
  const [open, setOpen] = useState(false)
  /** asked from here: the VM is about to go off, so nothing answers until it is back */
  const [asked, setAsked] = useState<{ type: string; before: unknown } | null>(null)
  const vm = data?.vm
  const changing = vm?.changingTo ?? null
  useEffect(() => {
    if (!asked && !changing) return
    const t = setInterval(() => void reload(), 5000)
    return () => clearInterval(t)
  }, [asked, changing, reload])
  useEffect(() => {
    // `before` is what was known when it was asked: an old error in it says nothing about this change
    if (asked && vm && vm !== asked.before && !vm.changingTo && (vm.type === asked.type || vm.error)) setAsked(null)
  }, [asked, vm])
  if (asked || changing) return <Text style={[s.muted, { paddingVertical: 10 }]}>{RESIZING}</Text>
  if (!vm) return null
  const change = (type: string, label: string, usd: number | null) =>
    Alert.alert(`Change to ${label}?`, `${usd === null ? '' : `About $${usd} a month. `}${RESIZE_NOTE}`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Change size',
        onPress: () => {
          setAsked({ type, before: vm })
          setOpen(false)
          client.cmd('server.resize', { type: type as (typeof VM_SIZES)[number]['type'] }).catch((e: unknown) => {
            setAsked(null)
            Alert.alert('The size did not change', e instanceof Error ? e.message : String(e))
          })
        },
      },
    ])
  return (
    <View style={{ paddingVertical: 10, gap: 4 }}>
      <ErrorLine text={vm.error} />
      {open
        ? sizeChoices(vm.type, zone).map((x) => (
            <Pressable
              key={x.type}
              accessibilityRole="button"
              accessibilityState={{ disabled: x.current }}
              disabled={x.current}
              onPress={() => change(x.type, x.label, x.usd)}
              style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', minHeight: 46, gap: 10, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)', opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={{ flex: 1, fontSize: 15, color: x.current ? colors.soft : colors.ink }}>{x.label}</Text>
              <Text style={s.muted}>{x.current ? 'now' : x.usd === null ? '' : `about $${x.usd} a month`}</Text>
            </Pressable>
          ))
        : null}
      <Button small kind="secondary" title={open ? 'Cancel' : 'Change size'} style={{ alignSelf: 'flex-start', marginTop: open ? 8 : 0 }} onPress={() => setOpen(!open)} />
    </View>
  )
}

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
      <Kicker text={'Your VM'} style={{ paddingTop: 18 }} />
      {m ? null : <ErrorLine text={error && /no command|unknown command/.test(error) ? 'Update Principia on the VM to see its size.' : error} />}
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
          <VmSize zone={m.cloud?.zone ?? null} />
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

/**
 * The subagents of a chat, in one line above the message box: how many run, their tokens and time. A tap opens the
 * list upwards, up to half the screen. While the keyboard is up only the line shows, so the box always has room.
 */
import type { Subagent } from '@principia/protocol'
import { memo, useMemo, useState } from 'react'
import { Keyboard, Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native'
import { countLabel, detailLine, sortSubagents, spokenDetail, subagentStatus, summary } from '../lib/subagents.ts'
import { useSubagents } from '../state/useSubagents.ts'
import { DownIcon } from './icons.tsx'
import { s, StatusIcon } from './kit.tsx'
import { colors } from './theme.ts'

const LINE = 44

const SubagentRow = memo(function SubagentRow({ a, detail, spoken }: { a: Subagent; detail: string; spoken: string }) {
  const running = a.status === 'running'
  return (
    <View accessible accessibilityLabel={a.now && a.status !== 'done' ? `${spoken}, ${a.now}` : spoken} style={{ flexDirection: 'row', gap: 10, paddingVertical: 8 }}>
      <View style={{ marginTop: 2 }}>
        <StatusIcon status={subagentStatus(a)} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ fontSize: 14, color: running ? colors.ink : colors.soft }} numberOfLines={2}>
          {a.name || 'Subagent'}
        </Text>
        <Text style={[s.muted, { fontSize: 12, fontVariant: ['tabular-nums'] }]}>{detail}</Text>
        {/* its latest step says nothing once it is done */}
        {a.now && a.status !== 'done' ? (
          <Text style={[s.mono, { color: running ? colors.soft : colors.muted }]} numberOfLines={1}>
            {a.now}
          </Text>
        ) : null}
      </View>
    </View>
  )
})

/** `typing`: the keyboard is up. `said`: how many run, by the agent itself. */
export const SubagentStrip = memo(function SubagentStrip({ agentId, said, typing }: { agentId: string; said: number; typing: boolean }) {
  const { data, now } = useSubagents(agentId, said)
  const { height } = useWindowDimensions()
  const [open, setOpen] = useState(false)
  const items = useMemo(() => sortSubagents(data?.items ?? []), [data])
  const line = data && summary(data, now)
  if (!data || !line) return null
  const shown = open && !typing
  const running = line.status === 'working'
  const older = data.total - items.length
  const toggle = () => {
    setOpen(!shown)
    if (!shown) Keyboard.dismiss()
  }
  return (
    <View style={{ borderRadius: 22, borderWidth: 1, borderColor: colors.glassLine, backgroundColor: colors.glass, overflow: 'hidden' }}>
      {shown ? (
        <ScrollView style={{ flexGrow: 0, maxHeight: height / 2 - LINE, borderBottomWidth: 1, borderColor: colors.line }} contentContainerStyle={{ paddingHorizontal: 14, paddingVertical: 6 }}>
          {items.map((a) => (
            <SubagentRow key={a.id} a={a} detail={detailLine(a, now)} spoken={spokenDetail(a, now)} />
          ))}
          {older > 0 ? <Text style={[s.muted, { fontSize: 12, paddingVertical: 8 }]}>{countLabel(older)} more, not listed</Text> : null}
        </ScrollView>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: shown }}
        accessibilityLabel={line.spoken}
        accessibilityHint={shown ? 'Closes the list above' : 'Opens the list above'}
        onPress={toggle}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: LINE, paddingHorizontal: 14, paddingVertical: 8, opacity: pressed ? 0.7 : 1 })}
      >
        <View style={{ opacity: running ? 1 : 0.6 }}>
          <StatusIcon status={line.status} />
        </View>
        <Text style={{ flex: 1, fontSize: 13, color: running ? colors.soft : colors.muted, fontVariant: ['tabular-nums'] }} numberOfLines={2}>
          {line.text}
        </Text>
        <View style={{ transform: [{ rotate: shown ? '0deg' : '180deg' }] }}>
          <DownIcon size={12} color={colors.muted} width={2.2} />
        </View>
      </Pressable>
    </View>
  )
})

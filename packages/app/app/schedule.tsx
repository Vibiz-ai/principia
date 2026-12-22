/** Routines as a schedule (OpenBot): a strip of days, what fires that day with its last result, a switch each. */
import type { Routine, Run } from '@principia/protocol'
import { router } from 'expo-router'
import { useMemo, useState } from 'react'
import { ActionSheetIOS, Alert, Platform, Pressable, RefreshControl, ScrollView, Switch, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { addDays, dayEntries, lastRuns, startOfDay } from '../src/lib/schedule.ts'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon } from '../src/ui/icons.tsx'
import { Empty, ErrorLine, IconButton, Kicker, s, Tile } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { ago, clock, colors, fonts } from '../src/ui/theme.ts'

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function runTile(r: Run | null): { color: string; running: boolean; text: string } {
  if (!r) return { color: colors.faint, running: false, text: 'not run yet' }
  if (r.status === 'running' || r.status === 'queued') return { color: colors.run, running: true, text: r.status === 'running' ? 'running now' : 'queued' }
  const when = r.endedAt ?? r.startedAt ?? r.queuedAt
  const cost = r.costUsd > 0 ? ` · $${r.costUsd.toFixed(2)}` : ''
  if (r.status === 'succeeded') return { color: colors.ok, running: false, text: `last ok ${ago(when)} ago${cost}` }
  if (r.status === 'skipped') return { color: colors.faint, running: false, text: `last skipped${r.reason ? `: ${r.reason}` : ''}` }
  return { color: colors.fail, running: false, text: `last ${r.status}${r.reason ? `: ${r.reason}` : ''}` }
}

function Schedule() {
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const drawer = useDrawer()
  const today = startOfDay(new Date())
  const [offset, setOffset] = useState(0)
  const day = addDays(today, offset)

  const base = useQuery(
    async () => {
      const [routines, runs, projects] = await Promise.all([client.cmd('routine.list', {}), client.cmd('run.list', { limit: 200 }), client.cmd('project.list', {})])
      return { routines: routines.items, runs: runs.items, projects: new Map(projects.items.map((p) => [p.id, p.name])) }
    },
    ['routine', 'run', 'project'],
  )
  const previews = useQuery(
    async () => {
      const list = (base.data?.routines ?? []).filter((r) => r.enabled)
      const from = startOfDay(day).toISOString()
      const out = await Promise.all(list.map(async (r) => [r.id, (await client.cmd('routine.preview', { cron: r.trigger.cron, tz: r.trigger.tz, from, count: 50 })).times] as const))
      return new Map(out)
    },
    [],
    [base.data, offset],
  )

  const entries = useMemo(
    () => (base.data && previews.data ? dayEntries(base.data.routines, previews.data, base.data.runs, day, new Date()) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [base.data, previews.data, offset],
  )
  const paused = (base.data?.routines ?? []).filter((r) => !r.enabled)
  const last = useMemo(() => lastRuns(base.data?.runs ?? []), [base.data])

  const toggle = async (r: Routine, on: boolean) => {
    try {
      await client.cmd(on ? 'routine.enable' : 'routine.disable', { routineId: r.id })
      void base.reload()
    } catch (e) {
      Alert.alert(on ? 'Not turned on' : 'Not paused', e instanceof Error ? e.message : String(e))
    }
  }

  const menu = (r: Routine) => {
    const run = last.get(r.id)
    const runNow = async () => {
      try {
        const started = await client.cmd('routine.run', { routineId: r.id })
        void base.reload()
        if (started.agentId) router.push(`/agent/${started.agentId}`)
      } catch (e) {
        Alert.alert('Not started', e instanceof Error ? e.message : String(e))
      }
    }
    const options = ['Run now', ...(run?.agentId ? ['Open last run'] : []), 'Cancel']
    const pick = (i: number) => {
      if (options[i] === 'Run now') void runNow()
      if (options[i] === 'Open last run' && run?.agentId) router.push(`/agent/${run.agentId}`)
    }
    if (Platform.OS === 'ios') ActionSheetIOS.showActionSheetWithOptions({ title: r.name, message: r.prompt.slice(0, 300), options, cancelButtonIndex: options.length - 1 }, pick)
    else Alert.alert(r.name, r.prompt.slice(0, 300), options.slice(0, -1).map((text, i) => ({ text, onPress: () => pick(i) })).concat([{ text: 'Cancel', onPress: () => {} }]))
  }

  const row = (r: Routine, times: string[], dim = false) => {
    const t = runTile(last.get(r.id) ?? null)
    const project = base.data?.projects.get(r.projectId) ?? ''
    return (
      <Pressable key={r.id} onPress={() => menu(r)} style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)', opacity: pressed ? 0.7 : 1 })}>
        <View style={{ width: 48 }}>
          <Text style={{ fontFamily: fonts.mono, fontSize: 13, color: dim ? colors.muted : colors.soft }}>{times[0] ? clock(times[0]) : '—'}</Text>
          {times.length > 1 ? <Text style={[s.muted, { fontSize: 11 }]}>+{times.length - 1}</Text> : null}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: 15, fontWeight: '500', color: dim ? colors.muted : colors.ink }} numberOfLines={1}>
            {r.name}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
            <Tile color={t.color} running={t.running} size={7} />
            <Text style={[s.muted, { fontSize: 12, flex: 1 }]} numberOfLines={1}>
              {project} · {dim ? 'paused' : t.text}
            </Text>
          </View>
        </View>
        <Switch
          value={r.enabled}
          onValueChange={(v) => void toggle(r, v)}
          accessibilityLabel={`${r.name} on`}
          trackColor={{ false: 'rgba(255,255,255,0.12)', true: colors.ink }}
          thumbColor={r.enabled ? colors.bg : colors.muted}
          ios_backgroundColor="rgba(255,255,255,0.12)"
        />
      </Pressable>
    )
  }

  const left = offset === 0 ? entries.reduce((n, e) => n + e.times.length, 0) : null
  return (
    <View style={[s.screen, { paddingTop: insets.top }]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 }}>
        <IconButton label="Open menu" onPress={drawer.open}>
          <MenuIcon size={20} />
        </IconButton>
      </View>
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 24 }}
        refreshControl={<RefreshControl refreshing={base.loading && !!base.data} onRefresh={() => void base.reload()} tintColor={colors.ink} />}
      >
        <Text accessibilityRole="header" style={s.display}>
          Schedule
        </Text>
        <Text style={[s.muted, { paddingTop: 2, paddingBottom: 12 }]}>
          {offset === 0 ? 'Today' : day.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' })}
          {left !== null ? ` · ${left} run${left === 1 ? '' : 's'} left` : ''}
        </Text>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          {Array.from({ length: 7 }, (_, i) => {
            const d = addDays(today, i)
            const on = i === offset
            return (
              <Pressable
                key={i}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                accessibilityLabel={d.toDateString()}
                onPress={() => setOffset(i)}
                style={{ flex: 1, height: 62, borderRadius: 16, alignItems: 'center', justifyContent: 'center', gap: 3, ...(on ? { backgroundColor: colors.ink } : { borderWidth: 1, borderColor: colors.line }) }}
              >
                <Text style={{ fontSize: 11, fontWeight: '500', color: on ? colors.bg : colors.muted }}>{DAY[d.getDay()]}</Text>
                <Text style={{ fontSize: 17, fontWeight: '600', color: on ? colors.bg : colors.soft }}>{d.getDate()}</Text>
              </Pressable>
            )
          })}
        </View>
        <ErrorLine text={base.error ?? previews.error} />
        <Kicker text={offset === 0 ? 'Next up' : 'That day'} style={{ paddingTop: 18 }} />
        {entries.map((e) => row(e.routine, e.times))}
        {base.data && previews.data && entries.length === 0 ? <Empty text={offset === 0 ? 'Nothing else runs today.' : 'Nothing runs that day.'} /> : null}
        {paused.length ? <Kicker text="Paused" style={{ paddingTop: 18 }} /> : null}
        {paused.map((r) => row(r, [], true))}
      </ScrollView>
    </View>
  )
}

export default paired(Schedule)

/**
 * Repeat a chat: turn it into a routine. The chat's first message is the prompt (editable); the agent's project, CLI
 * and permission mode carry over; a schedule picked in words (every day, weekdays, a weekday, every N hours) becomes
 * a cron in this phone's time zone. Creating it opens Schedule.
 */
import type { Agent, PermissionMode } from '@principia/protocol'
import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { cronOf, describeSchedule, firstPrompt, HOUR_STEPS, ownerTimeZone, type RepeatSchedule } from '../../src/lib/repeat.ts'
import { useReady } from '../../src/state/session.tsx'
import { useQuery } from '../../src/state/useQuery.ts'
import { Button, Chip, ErrorLine, Kicker, s, Segments } from '../../src/ui/kit.tsx'
import { paired } from '../../src/ui/Paired.tsx'
import { clock, colors, fonts } from '../../src/ui/theme.ts'

const HOURS = Array.from({ length: 24 }, (_, h) => h)
const MINUTES = [0, 15, 30, 45]
const DAYS = [1, 2, 3, 4, 5, 6, 0]
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MODE_LABEL: Record<PermissionMode, string> = { auto: 'Auto', default: 'Ask me', plan: 'Plan first', acceptEdits: 'Accept edits', bypassPermissions: 'Bypass permissions' }

type Kind = RepeatSchedule['kind']

function Repeat() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const tz = ownerTimeZone()
  const base = useQuery(
    async () => {
      const agent: Agent = await client.cmd('agent.get', { agentId: id })
      const [read, project] = await Promise.all([client.cmd('agent.read', { agentId: id, limit: 50 }), client.cmd('project.get', { projectId: agent.projectId })])
      return { agent, prompt: firstPrompt(read.items), project }
    },
    [],
    [id],
  )
  const [prompt, setPrompt] = useState<string | null>(null)
  const [name, setName] = useState<string | null>(null)
  const [kind, setKind] = useState<Kind>('daily')
  const [hour, setHour] = useState(9)
  const [minute, setMinute] = useState(0)
  const [day, setDay] = useState(1)
  const [every, setEvery] = useState(4)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!base.data) return
    setPrompt((p) => p ?? base.data!.prompt)
    setName((n) => n ?? base.data!.agent.name)
  }, [base.data])

  const schedule: RepeatSchedule = kind === 'hours' ? { kind, every } : kind === 'weekly' ? { kind, day, hour, minute } : { kind, hour, minute }
  const cron = cronOf(schedule)
  const preview = useQuery(async () => (await client.cmd('routine.preview', { cron, tz, count: 3 })).times, [], [cron, tz])
  const next = useMemo(() => (preview.data ?? []).map((t) => `${new Date(t).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${clock(t)}`), [preview.data])

  const agent = base.data?.agent
  const create = async () => {
    if (!agent || !prompt?.trim()) return
    setBusy(true)
    try {
      await client.cmd('routine.create', {
        projectId: agent.projectId,
        name: (name?.trim() || agent.name).slice(0, 120),
        prompt: prompt.trim(),
        trigger: { kind: 'cron', cron, tz },
        cli: agent.cli,
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.permissionMode ? { permissionMode: agent.permissionMode } : {}),
        worktree: agent.worktreeId !== null,
      })
      router.dismiss()
      router.navigate('/schedule')
    } catch (e) {
      Alert.alert('Not created', e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.panel }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ alignItems: 'center', paddingTop: 8 }}>
        <View style={{ width: 40, height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.2)' }} />
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingTop: 6 }}>
        <Pressable accessibilityRole="button" onPress={() => router.back()} hitSlop={8} style={{ minHeight: 44, justifyContent: 'center', width: 64 }}>
          <Text style={{ fontSize: 16, color: colors.soft }}>Cancel</Text>
        </Pressable>
        <Text accessibilityRole="header" style={{ fontFamily: fonts.display, fontSize: 20, color: colors.ink }}>
          Repeat
        </Text>
        <View style={{ width: 64 }} />
      </View>
      <ErrorLine text={base.error} />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 16, gap: 8 }}>
        <Kicker text="Prompt" />
        <TextInput
          value={prompt ?? ''}
          onChangeText={setPrompt}
          multiline
          placeholder="What it is told each time"
          placeholderTextColor={colors.faint}
          accessibilityLabel="Prompt"
          style={{ minHeight: 110, maxHeight: 220, padding: 16, paddingTop: 14, borderRadius: 18, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', backgroundColor: colors.bg, color: colors.ink, fontSize: 16, lineHeight: 23, textAlignVertical: 'top' }}
        />
        <Kicker text="Name" />
        <TextInput value={name ?? ''} onChangeText={setName} accessibilityLabel="Routine name" placeholderTextColor={colors.faint} style={s.input} maxLength={120} />
        {agent ? (
          <Text style={[s.muted, { paddingTop: 4 }]}>
            {base.data?.project.name} · {agent.cli}
            {agent.model ? ` · ${agent.model}` : ''}
            {agent.cli === 'claude' ? ` · ${agent.permissionMode ? MODE_LABEL[agent.permissionMode] : 'server default'} permissions` : ''}
            {agent.worktreeId ? ' · new worktree each run' : ' · main checkout'}
          </Text>
        ) : null}
        <Kicker text="When" />
        <Segments
          label="When"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'daily', label: 'Every day' },
            { value: 'weekdays', label: 'Weekdays' },
            { value: 'weekly', label: 'Weekly' },
            { value: 'hours', label: 'Hourly' },
          ]}
        />
        {kind === 'weekly' ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingTop: 6 }}>
            {DAYS.map((d) => (
              <Chip key={d} label={DAY_SHORT[d]!} on={d === day} onPress={() => setDay(d)} />
            ))}
          </ScrollView>
        ) : null}
        {kind === 'hours' ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingTop: 6 }}>
            {HOUR_STEPS.map((n) => (
              <Chip key={n} label={n === 1 ? 'Every hour' : `Every ${n} h`} on={n === every} onPress={() => setEvery(n)} />
            ))}
          </ScrollView>
        ) : (
          <>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingTop: 6 }}>
              {HOURS.map((h) => (
                <Chip key={h} label={String(h)} on={h === hour} onPress={() => setHour(h)} />
              ))}
            </ScrollView>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {MINUTES.map((m) => (
                <Chip key={m} label={`:${String(m).padStart(2, '0')}`} on={m === minute} onPress={() => setMinute(m)} />
              ))}
            </View>
          </>
        )}
        <Text style={[s.body, { paddingTop: 8 }]}>{describeSchedule(schedule)}</Text>
        <Text style={s.muted}>
          {next.length ? `Next: ${next.join(' · ')}` : ' '} · {tz}
        </Text>
      </ScrollView>
      <View style={{ paddingHorizontal: 18, paddingTop: 8, paddingBottom: Math.max(insets.bottom, 16) }}>
        <Button title="Create routine" onPress={() => void create()} busy={busy} disabled={!agent || !prompt?.trim()} />
      </View>
    </KeyboardAvoidingView>
  )
}

export default paired(Repeat)

/** Start an agent from the phone (Orca's new-workspace sheet, cut down): the task, the project, where, which CLI. */
import type { AgentCli, PermissionMode, Project } from '@principia/protocol'
import { router } from 'expo-router'
import { useEffect, useState } from 'react'
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { Button, ErrorLine, Kicker, s } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { colors, fonts } from '../src/ui/theme.ts'
import { lastProject, rememberProject } from '../src/native/prefs.ts'

function Segments<T extends string>({ value, options, onChange, label }: { value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void; label: string }) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: 'row', padding: 4, gap: 4, borderRadius: 22, backgroundColor: 'rgba(0,0,0,0.3)' }}>
      {options.map((o) => {
        const on = o.value === value
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityState={{ checked: on }}
            onPress={() => onChange(o.value)}
            style={{ flex: 1, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', backgroundColor: on ? colors.ink : 'transparent' }}
          >
            <Text style={{ fontSize: 14, fontWeight: on ? '600' : '500', color: on ? colors.bg : colors.soft }}>{o.label}</Text>
          </Pressable>
        )
      })}
    </View>
  )
}

function NewAgent() {
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const projects = useQuery(async () => (await client.cmd('project.list', {})).items, ['project'])
  const [prompt, setPrompt] = useState('')
  const [projectId, setProjectId] = useState<string | null>(null)
  const [where, setWhere] = useState<'new' | 'main'>('new')
  const [cli, setCli] = useState<AgentCli>('claude')
  const [mode, setMode] = useState<PermissionMode>('auto')
  const [busy, setBusy] = useState(false)

  // default to the project used last time
  useEffect(() => {
    if (projectId || !projects.data?.length) return
    void lastProject().then((id) => {
      const list = projects.data ?? []
      setProjectId(list.find((p) => p.id === id)?.id ?? list[0]!.id)
    })
  }, [projects.data, projectId])

  const start = async () => {
    if (!projectId || !prompt.trim()) return
    setBusy(true)
    try {
      const agent = await client.cmd('agent.launch', { projectId, prompt: prompt.trim(), cli, worktree: where, ...(cli === 'claude' ? { permissionMode: mode } : {}) })
      void rememberProject(projectId)
      router.dismiss()
      router.push(`/agent/${agent.id}`)
    } catch (e) {
      Alert.alert('Not started', e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const list: Project[] = projects.data ?? []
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
          New agent
        </Text>
        <View style={{ width: 64 }} />
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 16, gap: 8 }}>
        <TextInput
          value={prompt}
          onChangeText={setPrompt}
          autoFocus
          multiline
          placeholder="What should it do?"
          placeholderTextColor={colors.faint}
          accessibilityLabel="What should it do?"
          style={{ minHeight: 130, maxHeight: 260, marginTop: 8, padding: 16, paddingTop: 14, borderRadius: 18, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', backgroundColor: colors.bg, color: colors.ink, fontSize: 16, lineHeight: 23, textAlignVertical: 'top' }}
        />
        <Kicker text="Project" />
        <ErrorLine text={projects.error} />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }} keyboardShouldPersistTaps="handled">
          {list.map((p) => {
            const on = p.id === projectId
            return (
              <Pressable
                key={p.id}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                onPress={() => setProjectId(p.id)}
                style={{ height: 40, paddingHorizontal: 16, borderRadius: 20, justifyContent: 'center', ...(on ? { backgroundColor: colors.ink } : { backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine }) }}
              >
                <Text style={{ fontSize: 14, fontWeight: on ? '600' : '500', color: on ? colors.bg : colors.soft }}>{p.name}</Text>
              </Pressable>
            )
          })}
        </ScrollView>
        <Kicker text="Where" />
        <Segments
          label="Where"
          value={where}
          onChange={setWhere}
          options={[
            { value: 'new', label: 'New worktree' },
            { value: 'main', label: 'Main checkout' },
          ]}
        />
        <Kicker text="Agent" />
        <Segments
          label="Agent"
          value={cli}
          onChange={setCli}
          options={[
            { value: 'claude', label: 'Claude' },
            { value: 'codex', label: 'Codex' },
          ]}
        />
        {cli === 'claude' ? (
          <>
            <Kicker text="Permissions" />
            <Segments
              label="Permissions"
              value={mode}
              onChange={setMode}
              options={[
                { value: 'auto', label: 'Auto' },
                { value: 'default', label: 'Ask me' },
                { value: 'plan', label: 'Plan first' },
              ]}
            />
            <Text style={[s.muted, { marginTop: 2 }]}>
              {mode === 'auto' ? 'Works on its own; risky steps still come to you.' : mode === 'default' ? 'Every tool permission comes to your phone.' : 'Writes a plan and waits for you before changing anything.'}
            </Text>
          </>
        ) : null}
      </ScrollView>
      <View style={{ paddingHorizontal: 18, paddingTop: 8, paddingBottom: Math.max(insets.bottom, 16), gap: 8 }}>
        <Button title="Start agent" onPress={() => void start()} busy={busy} disabled={!prompt.trim() || !projectId} />
        <Text style={[s.muted, { textAlign: 'center', fontSize: 12 }]}>Runs on your server: your Mac can be off.</Text>
      </View>
    </KeyboardAvoidingView>
  )
}

export default paired(NewAgent)

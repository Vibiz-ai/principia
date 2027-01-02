/** Start an agent from the phone (Orca's new-workspace sheet, cut down): the task, the project, where, which CLI. */
import type { AgentCli, PermissionMode, Project } from '@principia/protocol'
import { router } from 'expo-router'
import { useEffect, useState } from 'react'
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { Button, ErrorLine, Kicker, s, Segments } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { colors, fonts } from '../src/ui/theme.ts'
import { lastProject, rememberProject } from '../src/native/prefs.ts'
import { AttachButton, ImageTray, MessageBody, useImages } from '../src/ui/Images.tsx'
import { NewProject } from '../src/ui/NewProject.tsx'
import { reporter } from '@principia/link/reporter'
import { localId, outbox, type Outgoing } from '../src/lib/outbox.ts'
import { projectNamedIn } from '../src/lib/newProject.ts'

function NewAgent() {
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const projects = useQuery(async () => (await client.cmd('project.list', {})).items, ['project'])
  const [prompt, setPrompt] = useState('')
  const [projectId, setProjectId] = useState<string | null>(null)
  // a project the owner tapped is never changed for them
  const [picked, setPicked] = useState(false)
  const [where, setWhere] = useState<'new' | 'main'>('new')
  const [cli, setCli] = useState<AgentCli>('claude')
  const [mode, setMode] = useState<PermissionMode>('auto')
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [added, setAdded] = useState<Project[]>([])

  // default to the project used last time
  useEffect(() => {
    if (projectId || !projects.data?.length) return
    void lastProject().then((id) => {
      const list = projects.data ?? []
      setProjectId(list.find((p) => p.id === id)?.id ?? list[0]!.id)
    })
  }, [projects.data, projectId])

  // the task names a project ("…in principia"): start there instead of the last one used
  useEffect(() => {
    if (picked) return
    const named = projectNamedIn(prompt, [...(projects.data ?? []), ...added])
    if (named && named.id !== projectId) setProjectId(named.id)
  }, [prompt, picked, projects.data, added, projectId])

  const images = useImages()
  const ready = (!!prompt.trim() || images.drafts.length > 0) && !images.sending
  const start = async () => {
    if (!projectId || !ready) return
    setBusy(true)
    const out: Outgoing = { localId: localId(), text: images.message(prompt), at: Date.now(), status: 'sent', first: true }
    try {
      const agent = await client.cmd('agent.launch', { projectId, prompt: out.text, cli, worktree: where, ...(cli === 'claude' ? { permissionMode: mode } : {}) })
      void rememberProject(projectId)
      reporter.add('timing', 'new chat opened', { ms: Date.now() - out.at })
      outbox.set(agent.id, () => [out])
      router.dismiss()
      router.push(`/agent/${agent.id}`)
    } catch (e) {
      Alert.alert('Not started', e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const onAdded = (p: Project) => {
    setAdded((a) => [...a, p])
    setProjectId(p.id)
    setPicked(true)
    setAdding(false)
  }

  const loaded: Project[] = projects.data ?? []
  const list: Project[] = [...loaded, ...added.filter((a) => !loaded.some((p) => p.id === a.id))]
  const current = list.find((p) => p.id === projectId) ?? null
  // on its way: shown as the chat it is about to be (not started: the form comes back with the task still in it)
  if (busy) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, paddingHorizontal: 18, paddingTop: 28 }}>
        <View style={{ alignSelf: 'flex-end', maxWidth: '84%', paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1, borderColor: colors.glassLine }}>
          <MessageBody text={images.message(prompt)} />
        </View>
        <Text accessibilityLiveRegion="polite" style={[s.muted, { marginTop: 18 }]}>
          Starting…
        </Text>
      </View>
    )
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
        <ImageTray images={images} />
        <View style={{ alignSelf: 'flex-start' }}>
          <AttachButton images={images} />
        </View>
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
                onPress={() => (setProjectId(p.id), setPicked(true))}
                style={{ height: 40, paddingHorizontal: 16, borderRadius: 20, justifyContent: 'center', ...(on ? { backgroundColor: colors.ink } : { backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine }) }}
              >
                <Text style={{ fontSize: 14, fontWeight: on ? '600' : '500', color: on ? colors.bg : colors.soft }}>{p.name}</Text>
              </Pressable>
            )
          })}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="New project"
            onPress={() => setAdding((v) => !v)}
            style={{ height: 40, paddingHorizontal: 16, borderRadius: 20, justifyContent: 'center', borderWidth: 1, borderStyle: 'dashed', borderColor: colors.glassLine }}
          >
            <Text style={{ fontSize: 14, fontWeight: '500', color: colors.soft }}>{adding ? 'Close' : '+ New project'}</Text>
          </Pressable>
        </ScrollView>
        {adding ? <NewProject onAdded={onAdded} /> : null}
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
        <Button title={current ? `Start in ${current.name}` : 'Start agent'} onPress={() => void start()} busy={busy} disabled={!ready || !projectId} />
        <Text style={[s.muted, { textAlign: 'center', fontSize: 12 }]}>Runs on your VM: your Mac can be off.</Text>
      </View>
    </KeyboardAvoidingView>
  )
}

export default paired(NewAgent)

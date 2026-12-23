/**
 * One past session: its conversation (user right, assistant left, tools left out) and a composer to continue it as a
 * Principia agent. A session that already is a live agent opens that chat instead. When no project matches the
 * session, pick one (or add its repo) first.
 */
import { PrincipiaError, TERMINAL_AGENT_STATES, type Project, type SessionMessage } from '@principia/protocol'
import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { Alert, FlatList, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { repoSource } from '../../src/lib/repoSource.ts'
import { keyFromParam, machineLabel, metaLine, placeOf } from '../../src/lib/sessions.ts'
import { useReady } from '../../src/state/session.tsx'
import { useQuery } from '../../src/state/useQuery.ts'
import { BackIcon } from '../../src/ui/icons.tsx'
import { Button, ErrorLine, IconButton, Kicker, s } from '../../src/ui/kit.tsx'
import { paired } from '../../src/ui/Paired.tsx'
import { colors } from '../../src/ui/theme.ts'

function Bubble({ m }: { m: SessionMessage }) {
  return m.role === 'user' ? (
    <View style={{ alignSelf: 'flex-end', maxWidth: '84%', marginTop: 14, paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1, borderColor: colors.glassLine }}>
      <Text style={{ fontSize: 15, lineHeight: 21, color: colors.ink }} selectable>
        {m.text}
      </Text>
    </View>
  ) : (
    <Text style={{ marginTop: 12, fontSize: 15, lineHeight: 23, color: colors.ink }} selectable>
      {m.text}
    </Text>
  )
}

function SessionScreen() {
  const params = useLocalSearchParams<{ key: string }>()
  const key = keyFromParam(params.key)
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const list = useRef<FlatList<SessionMessage>>(null)
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [projectId, setProjectId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [repo, setRepo] = useState('')
  const [added, setAdded] = useState<Project[]>([])
  const [addBusy, setAddBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)

  const got = useQuery(async () => client.cmd('session.get', { key }), [], [key])
  const hit = got.data?.session ?? null
  const messages = got.data?.messages ?? []
  const agentId = hit?.agentId ?? null
  const agent = useQuery(async () => (agentId ? client.cmd('agent.get', { agentId }) : null), ['agent'], [agentId])
  const needsProject = !!hit && !hit.projectId
  const projects = useQuery(async () => (needsProject ? (await client.cmd('project.list', {})).items : []), ['project'], [needsProject])

  // a live agent already carries this session: its chat is the way on. While it loads, assume it is live.
  const agentLive = !!agentId && (agent.data ? !TERMINAL_AGENT_STATES.includes(agent.data.state) : !agent.error)

  // offer the session's own repo when adding a project
  useEffect(() => {
    if (adding && !repo && hit?.repo) setRepo(hit.repo)
  }, [adding, repo, hit?.repo])

  const openChat = () => {
    if (agentId) router.push(`/agent/${agentId}`)
  }

  const go = async () => {
    const text = prompt.trim()
    if (!hit || !text || (needsProject && !projectId)) return
    setBusy(true)
    try {
      const a = await client.cmd('session.continue', { key: hit.key, prompt: text, ...(projectId ? { projectId } : {}) })
      router.replace(`/agent/${a.id}`)
    } catch (e) {
      const err = e instanceof PrincipiaError ? e : null
      const message = e instanceof Error ? e.message : String(e)
      if (err?.code === 'conflict' && agentId) {
        Alert.alert('Already running', err.hint ?? message, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Open chat', onPress: openChat },
        ])
      } else {
        Alert.alert('Not continued', err?.hint ? `${message}\n\n${err.hint}` : message)
      }
    } finally {
      setBusy(false)
    }
  }

  const addProject = async () => {
    const r = repoSource(repo)
    if (!r) return
    setAddBusy(true)
    setAddError(null)
    try {
      const p = await client.cmd('project.add', { name: r.name, repoUrl: r.url })
      setAdded((a) => [...a, p])
      setProjectId(p.id)
      setRepo('')
      setAdding(false)
    } catch (e) {
      setAddError(e instanceof Error ? e.message : String(e))
    } finally {
      setAddBusy(false)
    }
  }

  const loaded: Project[] = projects.data ?? []
  const choices: Project[] = [...loaded, ...added.filter((a) => !loaded.some((p) => p.id === a.id))]
  const place = hit ? placeOf(hit) : ''

  return (
    <KeyboardAvoidingView style={[s.screen, { paddingTop: insets.top }]} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 1, borderColor: colors.line }}>
        <IconButton label="Back" onPress={() => (router.canGoBack() ? router.back() : router.replace('/sessions'))}>
          <BackIcon size={20} color={colors.ink} width={2} />
        </IconButton>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.title} numberOfLines={1}>
            {hit ? hit.title || 'Untitled session' : 'Session'}
          </Text>
          <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
            {hit ? `${place ? `${place} · ` : ''}${metaLine(hit)}` : ''}
          </Text>
        </View>
      </View>
      <ErrorLine text={got.error} />
      <FlatList
        ref={list}
        data={messages}
        keyExtractor={(_, i) => String(i)}
        onContentSizeChange={() => list.current?.scrollToEnd({ animated: false })}
        keyboardDismissMode="interactive"
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16 }}
        ListHeaderComponent={got.data?.truncated ? <Text style={[s.muted, { textAlign: 'center', marginTop: 8 }]}>Older messages left out.</Text> : undefined}
        renderItem={({ item }) => <Bubble m={item} />}
        ListEmptyComponent={got.data ? <Text style={[s.muted, { marginTop: 24, textAlign: 'center' }]}>No messages in this session.</Text> : undefined}
      />
      {hit ? (
        <View style={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: Math.max(insets.bottom, 10), gap: 8 }}>
          {agentLive ? (
            <>
              <Text style={[s.muted, { textAlign: 'center' }]}>This session is running as {agent.data ? agent.data.name : 'an agent'}.</Text>
              <Button title="Open chat" onPress={openChat} />
            </>
          ) : (
            <>
              {agentId ? <Button kind="secondary" small title="Open chat" onPress={openChat} style={{ alignSelf: 'center' }} /> : null}
              {needsProject ? (
                <View style={{ gap: 8 }}>
                  <Kicker text="Project" style={{ paddingTop: 4 }} />
                  <ErrorLine text={projects.error} />
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }} keyboardShouldPersistTaps="handled">
                    {choices.map((p) => {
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
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="New project"
                      onPress={() => setAdding((v) => !v)}
                      style={{ height: 40, paddingHorizontal: 16, borderRadius: 20, justifyContent: 'center', borderWidth: 1, borderStyle: 'dashed', borderColor: colors.glassLine }}
                    >
                      <Text style={{ fontSize: 14, fontWeight: '500', color: colors.soft }}>{adding ? 'Close' : '+ New project'}</Text>
                    </Pressable>
                  </ScrollView>
                  {adding ? (
                    <View style={{ gap: 8, padding: 14, borderRadius: 18, borderWidth: 1, borderColor: colors.glassLine, backgroundColor: colors.glass }}>
                      <Text style={[s.muted, { fontSize: 13 }]}>A GitHub repo: the server clones it, then the agent works in it.</Text>
                      <TextInput
                        value={repo}
                        onChangeText={setRepo}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="owner/repo or a GitHub link"
                        placeholderTextColor={colors.faint}
                        accessibilityLabel="GitHub repo"
                        onSubmitEditing={() => void addProject()}
                        style={{ height: 44, paddingHorizontal: 14, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', backgroundColor: colors.bg, color: colors.ink, fontSize: 15 }}
                      />
                      <ErrorLine text={addError} />
                      <Button title={addBusy ? 'Cloning…' : 'Add project'} onPress={() => void addProject()} busy={addBusy} disabled={!repoSource(repo)} />
                    </View>
                  ) : null}
                </View>
              ) : null}
              <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 6, padding: 6, paddingLeft: 16, borderRadius: 26, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', backgroundColor: 'rgba(29,34,37,0.92)' }}>
                <TextInput
                  value={prompt}
                  onChangeText={setPrompt}
                  placeholder="What should it do next?"
                  placeholderTextColor={colors.faint}
                  accessibilityLabel="What should it do next?"
                  multiline
                  style={{ flex: 1, maxHeight: 130, minHeight: 40, paddingTop: 10, paddingBottom: 10, color: colors.ink, fontSize: 16 }}
                />
                <Button small title="Continue" onPress={() => void go()} busy={busy} disabled={!prompt.trim() || (needsProject && !projectId)} style={{ minHeight: 40 }} />
              </View>
              <Text style={[s.muted, { textAlign: 'center', fontSize: 12 }]}>
                {hit.resumable
                  ? `Resumes this ${hit.cli === 'claude' ? 'Claude' : 'Codex'} session on your server.`
                  : `From ${machineLabel(hit.machine)}: a new agent starts with this conversation as context.`}
              </Text>
            </>
          )}
        </View>
      ) : null}
    </KeyboardAvoidingView>
  )
}

export default paired(SessionScreen)

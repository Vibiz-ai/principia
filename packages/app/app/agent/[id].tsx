import { TERMINAL_AGENT_STATES, type Agent, type TranscriptItem } from '@principia/protocol'
import { Stack, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, FlatList, KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from 'react-native'
import { useReady } from '../../src/state/session.tsx'
import { Button, ErrorLine, s, StateBadge } from '../../src/ui/kit.tsx'
import { TerminalView } from '../../src/ui/TerminalView.tsx'
import { colors } from '../../src/ui/theme.ts'

const PAGE = 500

function useAgent(agentId: string) {
  const { client, stream, resyncs } = useReady()
  const [agent, setAgent] = useState<Agent | null>(null)
  const [items, setItems] = useState<TranscriptItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const lastSeq = useRef(-1)
  const fetching = useRef(false)

  const fetchMore = useCallback(async () => {
    if (fetching.current) return
    fetching.current = true
    try {
      for (;;) {
        const page = await client.cmd('agent.read', { agentId, after: lastSeq.current, limit: PAGE })
        if (page.items.length) {
          lastSeq.current = page.items[page.items.length - 1]!.seq
          setItems((old) => [...old, ...page.items])
        }
        if (page.items.length < PAGE) break
      }
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      fetching.current = false
    }
  }, [client, agentId])

  const refresh = useCallback(async () => {
    try {
      setAgent(await client.cmd('agent.get', { agentId }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    await fetchMore()
  }, [client, agentId, fetchMore])

  useEffect(() => {
    lastSeq.current = -1
    setItems([])
    void refresh()
  }, [agentId, refresh, resyncs])

  useEffect(
    () =>
      stream.on(['agent'], (b) => {
        if (b.type === 'agent.updated' && b.agent.id === agentId) setAgent(b.agent)
        if (b.type === 'agent.transcript' && b.agentId === agentId && b.lastSeq > lastSeq.current) void fetchMore()
      }),
    [stream, agentId, fetchMore],
  )
  return { agent, setAgent, items, error }
}

const ROLE_LABEL: Record<TranscriptItem['role'], string> = { user: 'You', assistant: 'Agent', tool_use: 'Tool', tool_result: 'Result', system: 'System' }

function Bubble({ item }: { item: TranscriptItem }) {
  const [open, setOpen] = useState(false)
  const tool = item.role === 'tool_use' || item.role === 'tool_result' || item.role === 'system'
  const mine = item.role === 'user'
  return (
    <Pressable onPress={tool ? () => setOpen((o) => !o) : undefined}>
      <View
        style={{
          marginHorizontal: 12,
          marginTop: 8,
          padding: tool ? 8 : 12,
          borderRadius: 12,
          alignSelf: mine ? 'flex-end' : 'stretch',
          maxWidth: mine ? '85%' : '100%',
          backgroundColor: mine ? colors.brand : tool ? '#EEF2F6' : colors.card,
        }}
      >
        <Text style={[s.muted, mine && { color: '#E6F4FB' }]}>
          {ROLE_LABEL[item.role]}
          {item.toolName ? ` · ${item.toolName}` : ''}
        </Text>
        <Text style={[tool ? s.mono : s.body, mine && { color: '#FFFFFF' }, { marginTop: 2 }]} numberOfLines={tool && !open ? 3 : undefined} selectable={!tool || open}>
          {item.text}
        </Text>
      </View>
    </Pressable>
  )
}

export default function AgentScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const { client } = useReady()
  const { agent, setAgent, items, error } = useAgent(id)
  const [tab, setTab] = useState<'chat' | 'terminal'>('chat')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const list = useRef<FlatList<TranscriptItem>>(null)

  const send = async () => {
    const body = text.trim()
    if (!body) return
    setSending(true)
    try {
      const res = await client.cmd('agent.send', { agentId: id, text: body })
      setAgent(res.agent)
      setText('')
    } catch (e) {
      Alert.alert('Not sent', e instanceof Error ? e.message : String(e))
    } finally {
      setSending(false)
    }
  }

  const act = async (what: 'stop' | 'resume') => {
    try {
      setAgent(what === 'stop' ? await client.cmd('agent.stop', { agentId: id }) : await client.cmd('agent.resume', { agentId: id }))
    } catch (e) {
      Alert.alert(what === 'stop' ? 'Not stopped' : 'Not resumed', e instanceof Error ? e.message : String(e))
    }
  }

  const ended = agent ? TERMINAL_AGENT_STATES.includes(agent.state) : false

  return (
    <KeyboardAvoidingView style={s.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={90}>
      <Stack.Screen options={{ title: agent?.name ?? 'Agent' }} />
      {agent ? (
        <View style={{ padding: 12, borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.card }}>
          <View style={[s.row, { justifyContent: 'space-between' }]}>
            <StateBadge state={agent.state} />
            <Button title={ended ? 'Resume' : 'Stop'} kind="secondary" onPress={() => void act(ended ? 'resume' : 'stop')} style={{ minHeight: 32, paddingVertical: 6 }} />
          </View>
          {agent.stateDetail ? <Text style={s.body}>{agent.stateDetail}</Text> : null}
          {agent.report ? <Text style={[s.body, { color: colors.muted }]}>Report: {agent.report}</Text> : null}
          <View style={[s.row, { marginTop: 10 }]}>
            {(['chat', 'terminal'] as const).map((t) => (
              <Pressable key={t} onPress={() => setTab(t)} style={{ paddingVertical: 6, paddingHorizontal: 12, borderRadius: 8, backgroundColor: tab === t ? colors.brand : 'transparent' }}>
                <Text style={{ color: tab === t ? '#FFFFFF' : colors.text, fontWeight: '600' }}>{t === 'chat' ? 'Transcript' : 'Terminal'}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
      <ErrorLine text={error} />
      {tab === 'chat' ? (
        <FlatList
          ref={list}
          data={items}
          keyExtractor={(i) => String(i.seq)}
          renderItem={({ item }) => <Bubble item={item} />}
          onContentSizeChange={() => list.current?.scrollToEnd({ animated: false })}
          contentContainerStyle={{ paddingBottom: 12 }}
        />
      ) : (
        <TerminalView agentId={id} />
      )}
      <View style={[s.row, { padding: 8, borderTopWidth: 1, borderColor: colors.border, backgroundColor: colors.card }]}>
        <TextInput
          value={text}
          onChangeText={setText}
          placeholder={agent?.state === 'busy' ? 'Message (queued until its turn ends)' : 'Message'}
          multiline
          style={{ flex: 1, maxHeight: 120, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, color: colors.text }}
        />
        <Button title="Send" onPress={() => void send()} busy={sending} disabled={!text.trim()} />
      </View>
    </KeyboardAvoidingView>
  )
}

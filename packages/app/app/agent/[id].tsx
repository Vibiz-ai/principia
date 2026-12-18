/**
 * One agent as a chat: your messages, its text, tool steps folded into a line, approvals as cards right in the
 * thread (Allow / Deny, a typed note turns Deny into "Deny and send"), terminal keys when it asks something in its
 * terminal, and the live terminal behind the header button.
 */
import { TERMINAL_AGENT_STATES, type Agent, type Approval, type TranscriptItem } from '@principia/protocol'
import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, FlatList, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { pendingOutgoing, type Outgoing } from '../../src/lib/outbox.ts'
import { needsPresence } from '../../src/lib/presence.ts'
import { stepFailed, stepLine, toThread, type ThreadBlock } from '../../src/lib/thread.ts'
import { useChatMenu } from '../../src/state/chatMenu.ts'
import { useDecide } from '../../src/state/decide.ts'
import { useReady } from '../../src/state/session.tsx'
import { useQuery } from '../../src/state/useQuery.ts'
import { BackIcon, ChatIcon, ChevronIcon, DownIcon, ListIcon, SendIcon, TerminalIcon } from '../../src/ui/icons.tsx'
import { Avatar, Button, ErrorLine, IconButton, s, StateTile, Tile } from '../../src/ui/kit.tsx'
import { paired } from '../../src/ui/Paired.tsx'
import { TerminalView } from '../../src/ui/TerminalView.tsx'
import { ago, colors, fonts, STATE_COLOR, STATE_LABEL } from '../../src/ui/theme.ts'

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

function Steps({ block }: { block: Extract<ThreadBlock, { kind: 'steps' }> }) {
  const [open, setOpen] = useState(block.failed)
  const [detail, setDetail] = useState<number | null>(null)
  const color = block.failed ? colors.fail : colors.muted
  return (
    <View style={{ marginTop: 10 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((o) => !o)}
        hitSlop={6}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 32 }}
      >
        <ListIcon size={15} color={color} />
        <Text style={{ fontSize: 14, color }}>
          {block.summary}
          {block.failed ? ' · a step failed' : ''}
        </Text>
        {open ? <DownIcon size={12} color={color} width={2.2} /> : <ChevronIcon size={12} color={color} width={2.2} />}
      </Pressable>
      {open ? (
        <View style={{ marginTop: 4, marginLeft: 6, paddingLeft: 12, borderLeftWidth: 1, borderColor: colors.line, gap: 2 }}>
          {block.steps.map((st) => {
            const failed = stepFailed(st)
            const shown = detail === st.seq
            return (
              <Pressable key={st.seq} onPress={() => setDetail(shown ? null : st.seq)} style={{ paddingVertical: 4 }}>
                <Text style={[s.mono, { color: failed ? colors.fail : st.role === 'tool_use' ? colors.soft : colors.muted }]} numberOfLines={shown ? undefined : 1} selectable={shown}>
                  {shown ? `${st.toolName ?? st.role}\n${st.text}` : stepLine(st)}
                </Text>
              </Pressable>
            )
          })}
        </View>
      ) : null}
    </View>
  )
}

function ApprovalCard({ a, onDone }: { a: Approval; onDone: () => void }) {
  const { decide, busy } = useDecide(onDone)
  const [note, setNote] = useState('')
  const deny = note.trim() ? 'Deny and send' : 'Deny'
  return (
    <View style={{ marginTop: 14, padding: 16, gap: 12, borderRadius: 22, borderWidth: 1, borderColor: 'rgba(255,255,255,0.16)', backgroundColor: 'rgba(255,255,255,0.07)' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Tile color={colors.ink} />
        <Text style={[s.kicker, { color: colors.soft }]}>NEEDS YOU</Text>
        <View style={{ flex: 1 }} />
        <Text style={[s.muted, { fontSize: 12 }]}>{ago(a.requestedAt)} ago</Text>
      </View>
      <Text style={{ fontSize: 17, fontWeight: '600', color: colors.ink }}>{a.title}</Text>
      {a.cmd ? (
        <View style={{ padding: 12, borderRadius: 12, backgroundColor: colors.bg, borderWidth: 1, borderColor: colors.line }}>
          <Text style={[s.mono, { color: colors.ink, fontSize: 12.5 }]} selectable numberOfLines={6}>
            {a.cmd}
            {a.args != null ? ` ${JSON.stringify(a.args)}` : ''}
          </Text>
        </View>
      ) : null}
      {a.detail ? (
        <Pressable onPress={() => router.push(`/approval/${a.id}`)}>
          <Text style={[s.muted, { lineHeight: 19 }]} numberOfLines={4}>
            {a.detail}
          </Text>
          <Text style={[s.muted, { color: colors.soft, marginTop: 4 }]}>Read all</Text>
        </Pressable>
      ) : null}
      <TextInput
        value={note}
        onChangeText={setNote}
        placeholder="Add a note for the agent…"
        placeholderTextColor={colors.faint}
        accessibilityLabel="Note for the agent"
        style={[s.input, { fontSize: 15 }]}
      />
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title={deny} kind="secondary" onPress={() => void decide(a, 'deny', note).then((ok) => ok && setNote(''))} disabled={busy === a.id} style={{ flex: 1 }} />
        <Button title={needsPresence(a) ? 'Allow · Face ID' : 'Allow'} onPress={() => void decide(a, 'approve', note)} busy={busy === a.id} style={{ flex: 1 }} />
      </View>
    </View>
  )
}

/** Keys for a question the agent asks in its terminal (Claude Code's numbered choices). */
const KEYS: Array<{ label: string; data: string }> = [
  { label: '1', data: '1' },
  { label: '2', data: '2' },
  { label: '3', data: '3' },
  { label: 'Enter', data: '\r' },
  { label: 'Esc', data: '\x1b' },
  { label: '↑', data: '\x1b[A' },
  { label: '↓', data: '\x1b[B' },
]

function AgentScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const { client, stream } = useReady()
  const insets = useSafeAreaInsets()
  const { agent, setAgent, items, error } = useAgent(id)
  const pending = useQuery(
    async () => (await client.cmd('approval.list', { status: ['pending'], limit: 200 })).items.filter((a) => a.agentId === id),
    ['approval'],
    [id],
  )
  const project = useQuery(async () => (agent ? await client.cmd('project.get', { projectId: agent.projectId }) : null), ['project'], [agent?.projectId])
  const [view, setView] = useState<'chat' | 'terminal'>('chat')
  const [text, setText] = useState('')
  const [outbox, setOutbox] = useState<Outgoing[]>([])
  const [now, setNow] = useState(() => Date.now())
  /** the connection that holds the terminal: a reconnect gets a new id, so the next key takes it again */
  const writerConn = useRef<string | null>(null)
  const list = useRef<FlatList<ThreadBlock>>(null)
  const blocks = useMemo(() => toThread(items), [items])

  // your message shows at once; it leaves the outbox when the transcript has it
  const unsent = useMemo(() => pendingOutgoing(outbox, items, now), [outbox, items, now])
  useEffect(() => {
    if (!outbox.length) return
    const t = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [outbox.length])
  const patch = (localId: string, p: Partial<Outgoing>) => setOutbox((o) => o.map((x) => (x.localId === localId ? { ...x, ...p } : x)))

  const deliver = async (localId: string, body: string) => {
    patch(localId, { status: 'sending', at: Date.now() })
    try {
      const res = await client.cmd('agent.send', { agentId: id, text: body })
      setAgent(res.agent)
      patch(localId, { status: res.delivery === 'queued' ? 'queued' : 'sent' })
    } catch (e) {
      patch(localId, { status: 'failed', error: e instanceof Error ? e.message : String(e) })
    }
  }

  const send = () => {
    const body = text.trim()
    if (!body) return
    const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    setOutbox((o) => [...o, { localId, text: body, at: Date.now(), status: 'sending' }])
    setText('')
    void deliver(localId, body)
  }

  const act = async (what: 'stop' | 'resume') => {
    try {
      setAgent(what === 'stop' ? await client.cmd('agent.stop', { agentId: id }) : await client.cmd('agent.resume', { agentId: id }))
    } catch (e) {
      Alert.alert(what === 'stop' ? 'Not stopped' : 'Not resumed', e instanceof Error ? e.message : String(e))
    }
  }

  const key = async (data: string) => {
    try {
      const conn = stream.connId
      if (!conn) throw new Error('Offline: reconnecting')
      if (writerConn.current !== conn) {
        await client.cmd('terminal.take', { agentId: id, connId: conn })
        writerConn.current = conn
      }
      if (!stream.termInput(id, data)) throw new Error('Offline: reconnecting')
    } catch (e) {
      writerConn.current = null
      Alert.alert('Key not sent', e instanceof Error ? e.message : String(e))
    }
  }

  const chatMenu = useChatMenu(setAgent)
  const more = () => (agent ? chatMenu(agent) : undefined)

  const ended = agent ? TERMINAL_AGENT_STATES.includes(agent.state) : false
  const working = agent?.state === 'busy' || agent?.state === 'compacting'
  const approvals = pending.data ?? []
  const asksInTerminal = agent?.state === 'needs_input' && approvals.length === 0 && !!agent.procId

  return (
    <KeyboardAvoidingView style={[s.screen, { paddingTop: insets.top }]} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 1, borderColor: colors.line }}>
        <IconButton label="Back" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}>
          <BackIcon size={20} color={colors.ink} width={2} />
        </IconButton>
        {agent ? (
          <Pressable onPress={more} accessibilityRole="button" accessibilityLabel="Chat options">
            <Avatar name={agent.name} image={agent.avatar} state={agent.state} size={38} />
          </Pressable>
        ) : null}
        <Pressable onPress={more} onLongPress={more} style={{ flex: 1, minWidth: 0 }} accessibilityRole="button" accessibilityHint="Rename, picture, stop or resume">
          <Text style={s.title} numberOfLines={1}>
            {agent?.name ?? 'Agent'}
          </Text>
          <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
            {agent ? <Text style={{ color: STATE_COLOR[agent.state] }}>{STATE_LABEL[agent.state]}</Text> : null}
            {project.data ? ` · ${project.data.name}` : ''}
            {agent ? ` · ${agent.cli}` : ''}
          </Text>
        </Pressable>
        <IconButton label={view === 'chat' ? 'Show terminal' : 'Show chat'} onPress={() => setView((v) => (v === 'chat' ? 'terminal' : 'chat'))}>
          {view === 'chat' ? <TerminalIcon size={18} /> : <ChatIcon size={18} />}
        </IconButton>
      </View>
      <ErrorLine text={error} />
      {view === 'chat' ? (
        <FlatList
          ref={list}
          data={blocks}
          keyExtractor={(b) => b.key}
          onContentSizeChange={() => list.current?.scrollToEnd({ animated: false })}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16 }}
          renderItem={({ item: b }) =>
            b.kind === 'user' ? (
              <View style={{ alignSelf: 'flex-end', maxWidth: '84%', marginTop: 14, paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1, borderColor: colors.glassLine }}>
                <Text style={{ fontSize: 15, lineHeight: 21, color: colors.ink }} selectable>
                  {b.text}
                </Text>
              </View>
            ) : b.kind === 'text' ? (
              <Text style={{ marginTop: 12, fontSize: 15, lineHeight: 23, color: colors.ink }} selectable>
                {b.text}
              </Text>
            ) : (
              <Steps block={b} />
            )
          }
          ListEmptyComponent={agent && !unsent.length ? <Text style={[s.muted, { marginTop: 24, textAlign: 'center' }]}>No messages yet.</Text> : undefined}
          ListFooterComponent={
            <View>
              {unsent.map((o) => (
                <Pressable
                  key={o.localId}
                  disabled={o.status !== 'failed'}
                  onPress={() => void deliver(o.localId, o.text)}
                  onLongPress={() => setOutbox((list) => list.filter((x) => x.localId !== o.localId))}
                  accessibilityHint={o.status === 'failed' ? 'Tap to send again, hold to remove' : undefined}
                  style={{ alignSelf: 'flex-end', maxWidth: '84%', marginTop: 14, alignItems: 'flex-end', gap: 4 }}
                >
                  <View style={{ paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1, borderColor: o.status === 'failed' ? colors.fail : colors.glassLine, opacity: o.status === 'sending' ? 0.6 : 1 }}>
                    <Text style={{ fontSize: 15, lineHeight: 21, color: colors.ink }}>{o.text}</Text>
                  </View>
                  <Text style={[s.muted, { fontSize: 11, color: o.status === 'failed' ? colors.fail : colors.muted }]}>
                    {o.status === 'sending' ? 'Sending…' : o.status === 'queued' ? 'Queued · goes in when its turn ends' : o.status === 'sent' ? 'Sent' : `Not sent · tap to retry${o.error ? ` (${o.error.slice(0, 60)})` : ''}`}
                  </Text>
                </Pressable>
              ))}
              {agent?.report ? (
                <View style={{ marginTop: 16, padding: 14, borderRadius: 18, borderWidth: 1, borderColor: colors.glassLine, backgroundColor: colors.glass, gap: 6 }}>
                  <Text style={s.kicker}>REPORT</Text>
                  <Text style={{ fontSize: 15, lineHeight: 22, color: colors.ink }} selectable>
                    {agent.report}
                  </Text>
                </View>
              ) : null}
              {approvals.map((a) => (
                <ApprovalCard key={a.id} a={a} onDone={() => void pending.reload()} />
              ))}
              {agent && (working || agent.state === 'needs_input') && agent.stateDetail ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14 }}>
                  <StateTile state={agent.state} />
                  <Text style={{ flex: 1, fontSize: 14, color: agent.state === 'needs_input' ? colors.ink : colors.soft }} numberOfLines={4}>
                    {agent.stateDetail}
                  </Text>
                </View>
              ) : null}
            </View>
          }
        />
      ) : (
        <TerminalView agentId={id} />
      )}
      <View style={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: Math.max(insets.bottom, 10), gap: 8 }}>
        {asksInTerminal || view === 'terminal' ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8 }}>
            {KEYS.map((k) => (
              <Pressable
                key={k.label}
                accessibilityRole="button"
                accessibilityLabel={`Send ${k.label} to the terminal`}
                onPress={() => void key(k.data)}
                style={({ pressed }) => ({ height: 36, minWidth: 44, paddingHorizontal: 14, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? 'rgba(255,255,255,0.14)' : colors.glass, borderWidth: 1, borderColor: colors.glassLine })}
              >
                <Text style={{ fontFamily: fonts.mono, fontSize: 13, color: colors.soft }}>{k.label}</Text>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 6, padding: 6, paddingLeft: 16, borderRadius: 26, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', backgroundColor: 'rgba(29,34,37,0.92)' }}>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder={ended ? 'Message (resumes it)' : working ? 'Message (sent when its turn ends)' : `Message ${agent?.name ?? ''}`}
            placeholderTextColor={colors.faint}
            accessibilityLabel="Message"
            multiline
            style={{ flex: 1, maxHeight: 130, minHeight: 40, paddingTop: 10, paddingBottom: 10, color: colors.ink, fontSize: 16 }}
          />
          {text.trim() || !working ? (
            <IconButton label="Send" filled size={40} onPress={send}>
              <SendIcon size={18} color={colors.bg} width={2.4} />
            </IconButton>
          ) : (
            <IconButton label="Stop the agent" filled size={40} onPress={() => void act('stop')}>
              <View style={{ width: 12, height: 12, borderRadius: 2, backgroundColor: colors.bg }} />
            </IconButton>
          )}
        </View>
      </View>
    </KeyboardAvoidingView>
  )
}

export default paired(AgentScreen)

/**
 * One agent as a chat: your messages, its text, tool steps folded into a line, approvals as cards right in the
 * thread (Allow / Deny, a typed note turns Deny into "Deny and send"), terminal keys when it asks something in its
 * terminal, and the live terminal behind the header button. Hold Send (or the clock) to send a message later; it
 * shows as a "Later · Tomorrow 9:00" bubble with Cancel until it goes out.
 */
import { isIdleNotice, mergeLive, visibleLive, whyStopped } from '@principia/link/live'
import { chatStatus, STATUS_COLOR, STATUS_LABEL } from '@principia/link/status'
import { TERMINAL_AGENT_STATES, writerId, type Agent, type Approval, type Later, type LiveMessage, type TranscriptItem } from '@principia/protocol'
import { router, useLocalSearchParams } from 'expo-router'
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Alert, FlatList, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { laterLabel, pickedTime, pickerDays, quickPicks } from '../../src/lib/later.ts'
import { reporter } from '@principia/link/reporter'
import { localId as newLocalId, outbox as boxes, pendingOutgoing, type Outgoing } from '../../src/lib/outbox.ts'
import { needsPresence } from '../../src/lib/presence.ts'
import { sameBlock, stepFailed, stepLine, toThread, type ThreadBlock } from '../../src/lib/thread.ts'
import { useChatMenu } from '../../src/state/chatMenu.ts'
import { useDecide } from '../../src/state/decide.ts'
import { useReady } from '../../src/state/session.tsx'
import { useQuery } from '../../src/state/useQuery.ts'
import { useVoice } from '../../src/state/useVoice.ts'
import { BackIcon, ChatIcon, ChevronIcon, ClockIcon, DownIcon, ListIcon, MicIcon, SendIcon, TerminalIcon } from '../../src/ui/icons.tsx'
import { Avatar, Button, Chip, ErrorLine, IconButton, Kicker, s, StatusIcon, Tile } from '../../src/ui/kit.tsx'
import { Markdown } from '../../src/ui/Markdown.tsx'
import { paired } from '../../src/ui/Paired.tsx'
import { SubagentStrip } from '../../src/ui/SubagentStrip.tsx'
import { TerminalView } from '../../src/ui/TerminalView.tsx'
import { AttachButton, ImageTray, MessageBody, useImages } from '../../src/ui/Images.tsx'
import { chatView, type ChatView } from '../../src/native/prefs.ts'
import { VoiceBar } from '../../src/ui/VoiceBar.tsx'
import { ago, colors, fonts } from '../../src/ui/theme.ts'

const PAGE = 500

function useAgent(agentId: string) {
  const { client, stream, resyncs, connected } = useReady()
  const [agent, setAgent] = useState<Agent | null>(null)
  const [items, setItems] = useState<TranscriptItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const lastSeq = useRef(-1)
  const fetching = useRef(false)
  const again = useRef(false)
  const [live, setLive] = useState<LiveMessage[]>([])

  const fetchMore = useCallback(async () => {
    // news that comes during a load is loaded right after it, never dropped
    if (fetching.current) {
      again.current = true
      return
    }
    fetching.current = true
    again.current = false
    try {
      for (;;) {
        const page = await client.cmd('agent.read', { agentId, after: lastSeq.current, limit: PAGE })
        if (page.items.length) {
          lastSeq.current = page.items[page.items.length - 1]!.seq
          setItems((old) => [...old, ...page.items])
        }
        if (page.items.length < PAGE && !again.current) break
        again.current = false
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
    setLive([])
  }, [agentId])
  // on open, and again after a lost connection: only what is new is added, so nothing blinks
  useEffect(() => void refresh(), [refresh, resyncs, connected])

  useEffect(
    () =>
      stream.on(['agent'], (b) => {
        if (b.type === 'agent.updated' && b.agent.id === agentId) setAgent(b.agent)
        if (b.type === 'agent.transcript' && b.agentId === agentId && b.lastSeq > lastSeq.current) void fetchMore()
      }),
    [stream, agentId, fetchMore],
  )
  useEffect(() => stream.onLive((l) => l.agentId === agentId && setLive((list) => mergeLive(list, l))), [stream, agentId])
  const writing = useMemo(() => visibleLive(live, items), [live, items])
  return { agent, setAgent, items, live: writing, error }
}

function Steps({ block }: { block: Extract<ThreadBlock, { kind: 'steps' }> }) {
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState<number | null>(null)
  const color = colors.muted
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
          {block.steps.map((st, i) => {
            const failed = stepFailed(st)
            const shown = detail === i
            return (
              <Pressable key={i} onPress={() => setDetail(shown ? null : i)} style={{ paddingVertical: 4 }}>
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

const Row = memo(
  function Row({ b }: { b: ThreadBlock }) {
    if (b.kind === 'steps') return <Steps block={b} />
    if (b.kind === 'text')
      return (
        <View style={{ marginTop: 14 }}>
          <Markdown text={b.text} />
        </View>
      )
    return (
      <View style={{ alignSelf: 'flex-end', maxWidth: '84%', marginTop: 14, paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1, borderColor: colors.glassLine }}>
        <MessageBody text={b.text} />
      </View>
    )
  },
  (x, y) => sameBlock(x.b, y.b),
)
const renderRow = ({ item }: { item: ThreadBlock }) => <Row b={item} />
const rowKey = (b: ThreadBlock) => b.key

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

const MINUTES = [0, 15, 30, 45]
const HOURS = Array.from({ length: 24 }, (_, h) => h)

/** When to send the message: In 1 hour, Tonight 21:00, Tomorrow 9:00, or a day and time picked by hand. */
function LaterSheet({ text, onPick, onClose }: { text: string; onPick: (at: Date) => void; onClose: () => void }) {
  const insets = useSafeAreaInsets()
  const now = new Date()
  const [custom, setCustom] = useState(false)
  const days = pickerDays(now)
  const [day, setDay] = useState(0)
  const [hour, setHour] = useState(9)
  const [minute, setMinute] = useState(0)
  const picked = pickedTime(days[day]!.day, hour, minute, now)
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close" style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)' }} onPress={onClose} />
      <View style={{ backgroundColor: colors.panel, borderTopLeftRadius: 24, borderTopRightRadius: 24, borderWidth: 1, borderColor: colors.glassLine, paddingHorizontal: 18, paddingTop: 10, paddingBottom: Math.max(insets.bottom, 16), gap: 8 }}>
        <View style={{ alignItems: 'center' }}>
          <View style={{ width: 40, height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.2)' }} />
        </View>
        <Text accessibilityRole="header" style={{ fontFamily: fonts.display, fontSize: 20, color: colors.ink, paddingTop: 4 }}>
          Send later
        </Text>
        <Text style={s.muted} numberOfLines={2}>
          {text}
        </Text>
        {!custom ? (
          <View style={{ gap: 8, paddingTop: 6 }}>
            {quickPicks(now).map((p) => (
              <Button key={p.label} kind="secondary" title={p.label} onPress={() => onPick(p.at)} />
            ))}
            <Button kind="secondary" title="Pick…" onPress={() => setCustom(true)} />
          </View>
        ) : (
          <View style={{ gap: 4 }}>
            <Kicker text="Day" />
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {days.map((d, i) => (
                <Chip key={d.label} label={d.label} on={i === day} onPress={() => setDay(i)} />
              ))}
            </ScrollView>
            <Kicker text="Hour" />
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {HOURS.map((h) => (
                <Chip key={h} label={String(h)} on={h === hour} onPress={() => setHour(h)} />
              ))}
            </ScrollView>
            <Kicker text="Minute" />
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {MINUTES.map((m) => (
                <Chip key={m} label={`:${String(m).padStart(2, '0')}`} on={m === minute} onPress={() => setMinute(m)} />
              ))}
            </View>
            <Button
              title={picked ? `Send ${laterLabel(picked, now)}` : 'That time has passed'}
              disabled={!picked}
              onPress={() => picked && onPick(picked)}
              style={{ marginTop: 14 }}
            />
          </View>
        )}
        <Button kind="secondary" small title="Cancel" onPress={onClose} style={{ alignSelf: 'center', marginTop: 4 }} />
      </View>
    </Modal>
  )
}

function LaterBubble({ l, onCancel }: { l: Later; onCancel: () => void }) {
  return (
    <View style={{ alignSelf: 'flex-end', maxWidth: '84%', marginTop: 14, alignItems: 'flex-end', gap: 4 }}>
      <View style={{ paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, borderWidth: 1, borderStyle: 'dashed', borderColor: 'rgba(255,255,255,0.22)' }}>
        <Text style={{ fontSize: 15, lineHeight: 21, color: colors.soft }}>{l.text}</Text>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <ClockIcon size={12} color={colors.muted} />
        <Text style={[s.muted, { fontSize: 11 }]}>Later · {laterLabel(l.at)}</Text>
        {l.status === 'pending' ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Cancel the message for ${laterLabel(l.at)}`} onPress={onCancel} hitSlop={8}>
            <Text style={{ fontSize: 11, fontWeight: '600', color: colors.ink }}> · Cancel</Text>
          </Pressable>
        ) : (
          <Text style={[s.muted, { fontSize: 11 }]}> · Sending…</Text>
        )}
      </View>
    </View>
  )
}

function AgentScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const { client, stream } = useReady()
  const insets = useSafeAreaInsets()
  /** the keyboard covers the home indicator: no need to keep clear of it */
  const [typing, setTyping] = useState(false)
  useEffect(() => {
    const show = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', () => setTyping(true))
    const hide = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', () => setTyping(false))
    return () => {
      show.remove()
      hide.remove()
    }
  }, [])
  const { agent, setAgent, items, live, error } = useAgent(id)
  const pending = useQuery(
    async () => (await client.cmd('approval.list', { status: ['pending'], limit: 200 })).items.filter((a) => a.agentId === id),
    ['approval'],
    [id],
  )
  const project = useQuery(async () => (agent ? await client.cmd('project.get', { projectId: agent.projectId }) : null), ['project'], [agent?.projectId])
  const laters = useQuery(async () => (await client.cmd('agent.later.list', { agentId: id })).items, ['later'], [id])
  const [laterOpen, setLaterOpen] = useState(false)
  const [pref, setPref] = useState<ChatView | null>(null)
  useEffect(() => void chatView().then(setPref), [])
  /** what the header button chose for this chat, over the setting */
  const [picked, setView] = useState<ChatView | null>(null)
  // an agent that is not running has no terminal to show
  const view: ChatView = picked ?? (agent?.procId && pref ? pref : 'chat')
  const [text, setText] = useState('')
  const outbox = useSyncExternalStore(boxes.watch, () => boxes.get(id))
  const setOutbox = (next: (o: Outgoing[]) => Outgoing[]) => boxes.set(id, next)
  /** the message whose answer is awaited, and how much of the thread was there before it */
  const asked = useRef<{ at: number; items: number; what: string } | null>(null)
  const [now, setNow] = useState(() => Date.now())
  /** the connection that holds the terminal: a reconnect gets a new id, so the next key takes it again */
  const writerConn = useRef<string | null>(null)
  const list = useRef<FlatList<ThreadBlock>>(null)
  const voice = useVoice((said) => setText((t) => (t.trim() ? `${t.trimEnd()} ${said}` : said)))
  const [away, setAway] = useState(false)
  // the list is upside down: it opens at the newest message and stays there, unless the reader scrolled up
  const blocks = useMemo(() => toThread(items).reverse(), [items])

  // your message shows at once; it leaves the outbox when the transcript has it
  const unsent = useMemo(() => pendingOutgoing(outbox, items, now), [outbox, items, now])
  // left and opened again: only what the transcript still lacks comes back
  const unsentRef = useRef(unsent)
  unsentRef.current = unsent
  useEffect(() => {
    const first = boxes.get(id).find((o) => o.first)
    if (first) asked.current = { at: first.at, items: 0, what: 'first reply in a new chat' }
    return () => {
      const keep = new Set(unsentRef.current.map((o) => o.localId))
      // one sent in this very moment has not been drawn yet
      boxes.set(id, (l) => l.filter((o) => keep.has(o.localId) || o.status === 'sending').map(({ first: _, ...o }) => o))
    }
  }, [id])
  useEffect(() => {
    const a = asked.current
    if (!a || !(live.length || items.slice(a.items).some((i) => i.role !== 'user'))) return
    asked.current = null
    reporter.add('timing', a.what, { ms: Date.now() - a.at })
  }, [items, live])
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
      if (res.delivery === 'queued') asked.current = null
      patch(localId, { status: res.delivery === 'queued' ? 'queued' : 'sent' })
    } catch (e) {
      patch(localId, { status: 'failed', error: e instanceof Error ? e.message : String(e) })
    }
  }

  const images = useImages()
  const something = !!text.trim() || images.drafts.length > 0
  const ready = something && !images.sending
  const send = () => {
    if (!ready) return
    const body = images.message(text)
    const localId = newLocalId()
    const at = Date.now()
    setOutbox((o) => [...o, { localId, text: body, at, status: 'sending' }])
    asked.current = { at, items: items.length, what: 'first reply' }
    setText('')
    images.clear()
    setAway(false)
    list.current?.scrollToOffset({ offset: 0, animated: true })
    void deliver(localId, body)
  }

  const later = async (at: Date) => {
    setLaterOpen(false)
    if (!ready) return
    const body = images.message(text)
    try {
      await client.cmd('agent.later', { agentId: id, at: at.toISOString(), text: body })
      setText('')
      images.clear()
      void laters.reload()
    } catch (e) {
      Alert.alert('Not scheduled', e instanceof Error ? e.message : String(e))
    }
  }
  const cancelLater = async (l: Later) => {
    try {
      await client.cmd('agent.later.cancel', { laterId: l.id })
      void laters.reload()
    } catch (e) {
      Alert.alert('Not canceled', e instanceof Error ? e.message : String(e))
    }
  }
  const openLater = () => (ready ? setLaterOpen(true) : Alert.alert('Send later', 'Type the message first, then pick when it goes.'))

  const act = async (what: 'stop' | 'resume') => {
    try {
      setAgent(what === 'stop' ? await client.cmd('agent.stop', { agentId: id }) : await client.cmd('agent.resume', { agentId: id }))
    } catch (e) {
      Alert.alert(what === 'stop' ? 'Not stopped' : 'Not resumed', e instanceof Error ? e.message : String(e))
    }
  }

  /** makes this phone the one that types in the terminal and sets its size */
  const take = async () => {
    const conn = stream.connId
    if (!conn) throw new Error('Offline: reconnecting')
    await client.cmd('terminal.take', { agentId: id, connId: conn })
    writerConn.current = conn
  }
  useEffect(
    () =>
      stream.on(['terminal'], (b) => {
        // another device took it: the next key takes it back
        if (b.type === 'terminal.writer' && b.agentId === id && stream.connId && b.writer !== writerId.conn(stream.connId)) writerConn.current = null
      }),
    [stream, id],
  )
  const key = async (data: string) => {
    try {
      if (!stream.connId || writerConn.current !== stream.connId) await take()
      if (!stream.termInput(id, data)) throw new Error('Offline: reconnecting')
    } catch (e) {
      writerConn.current = null
      Alert.alert('Key not sent', e instanceof Error ? e.message : String(e))
    }
  }

  const bubble = (o: Outgoing) => (
    <Pressable
      key={o.localId}
      disabled={o.status !== 'failed'}
      onPress={() => void deliver(o.localId, o.text)}
      onLongPress={() => setOutbox((list) => list.filter((x) => x.localId !== o.localId))}
      accessibilityHint={o.status === 'failed' ? 'Tap to send again, hold to remove' : undefined}
      style={{ alignSelf: 'flex-end', maxWidth: '84%', marginTop: 14, alignItems: 'flex-end', gap: 4 }}
    >
      <View style={{ paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1, borderColor: o.status === 'failed' ? colors.fail : colors.glassLine, opacity: o.status === 'sending' ? 0.6 : 1 }}>
        <MessageBody text={o.text} />
      </View>
      <Text style={[s.muted, { fontSize: 11, color: o.status === 'failed' ? colors.fail : colors.muted }]}>
        {o.status === 'sending' ? 'Sending…' : o.status === 'queued' ? 'Queued · goes in when its turn ends' : o.status === 'sent' ? 'Sent' : `Not sent · tap to retry${o.error ? ` (${o.error.slice(0, 60)})` : ''}`}
      </Text>
    </Pressable>
  )

  const chatMenu = useChatMenu(setAgent)
  const more = () => (agent ? chatMenu(agent) : undefined)

  const ended = agent ? TERMINAL_AGENT_STATES.includes(agent.state) : false
  const working = agent?.state === 'busy' || agent?.state === 'compacting'
  const approvals = pending.data ?? []
  const asks = agent?.state === 'needs_input' && !isIdleNotice(agent.stateDetail)
  const asksInTerminal = asks && approvals.length === 0 && !!agent?.procId

  return (
    <KeyboardAvoidingView style={[s.screen, { paddingTop: insets.top }]} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 1, borderColor: colors.line }}>
        <IconButton label="Back" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}>
          <BackIcon size={20} color={colors.ink} width={2} />
        </IconButton>
        {agent ? (
          <Pressable onPress={more} accessibilityRole="button" accessibilityLabel="Chat options">
            <Avatar name={agent.name} image={agent.avatar} status={chatStatus(agent)} size={38} />
          </Pressable>
        ) : null}
        <Pressable onPress={more} onLongPress={more} style={{ flex: 1, minWidth: 0 }} accessibilityRole="button" accessibilityHint="Pin, repeat, rename, picture, stop or resume">
          <Text style={s.title} numberOfLines={1}>
            {agent?.name ?? 'Agent'}
          </Text>
          <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
            {agent ? <Text style={{ color: STATUS_COLOR[chatStatus(agent)] }}>{STATUS_LABEL[chatStatus(agent)]}</Text> : null}
            {project.data ? ` · ${project.data.name}` : ''}
            {agent ? ` · ${agent.cli}` : ''}
          </Text>
        </Pressable>
        <IconButton label={view === 'chat' ? 'Show terminal' : 'Show chat'} onPress={() => setView(view === 'chat' ? 'terminal' : 'chat')}>
          {view === 'chat' ? <TerminalIcon size={18} /> : <ChatIcon size={18} />}
        </IconButton>
      </View>
      <ErrorLine text={error} />
      {view === 'chat' ? (
        <FlatList
          ref={list}
          data={blocks}
          inverted
          keyExtractor={rowKey}
          // at the newest message it follows by itself; further up, what you read stays where it is
          maintainVisibleContentPosition={away ? { minIndexForVisible: 0 } : undefined}
          onScroll={(e) => setAway(e.nativeEvent.contentOffset.y > 60)}
          scrollEventThrottle={64}
          initialNumToRender={12}
          windowSize={11}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8 }}
          renderItem={renderRow}
          ListHeaderComponent={
            <View>
              {agent && !blocks.length && !unsent.length && !live.length ? <Text style={[s.muted, { marginBottom: 24, textAlign: 'center' }]}>No messages yet.</Text> : null}
              {live.map((l) => (
                <View key={l.messageId} style={{ marginTop: 14 }}>
                  <Markdown text={l.text} />
                </View>
              ))}
              {unsent.map(bubble)}
              {(laters.data ?? []).map((l) => (
                <LaterBubble key={l.id} l={l} onCancel={() => void cancelLater(l)} />
              ))}
              {agent?.report ? (
                <View style={{ marginTop: 16, padding: 14, borderRadius: 18, borderWidth: 1, borderColor: colors.glassLine, backgroundColor: colors.glass, gap: 6 }}>
                  <Text style={s.kicker}>REPORT</Text>
                  <Markdown text={agent.report} />
                </View>
              ) : null}
              {approvals.map((a) => (
                <ApprovalCard key={a.id} a={a} onDone={() => void pending.reload()} />
              ))}
              {agent && working && !agent.stateDetail && !live.some((l) => !l.final) ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14 }}>
                  <StatusIcon status={chatStatus(agent)} />
                  <Text style={{ fontSize: 14, color: colors.muted }}>{agent.state === 'compacting' ? 'Tidying up its memory…' : 'Working…'}</Text>
                </View>
              ) : null}
              {agent && (working || asks) && agent.stateDetail ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14 }}>
                  <StatusIcon status={chatStatus(agent)} />
                  <Text style={{ flex: 1, fontSize: 14, color: agent.state === 'needs_input' ? colors.ink : colors.soft }} numberOfLines={4}>
                    {agent.stateDetail}
                  </Text>
                </View>
              ) : null}
              {agent && whyStopped(agent) ? (
                <View style={{ flexDirection: 'row', gap: 10, marginTop: 14 }}>
                  <View style={{ marginTop: 2 }}>
                    <StatusIcon status={chatStatus(agent)} />
                  </View>
                  <Text style={{ flex: 1, fontSize: 14, lineHeight: 20, color: colors.ink }}>{whyStopped(agent)}</Text>
                </View>
              ) : null}
            </View>
          }
        />
      ) : (
        <>
          {agent?.procId ? (
            <TerminalView key={agent.procId} agentId={id} take={take} />
          ) : (
            <View style={{ flex: 1, justifyContent: 'center' }}>
              <Text style={[s.muted, { textAlign: 'center' }]}>Not running. A message starts it again.</Text>
            </View>
          )}
          {approvals.length || unsent.some((o) => o.status !== 'sent') ? (
            <ScrollView style={{ flexGrow: 0, maxHeight: '45%' }} contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 8 }} keyboardShouldPersistTaps="handled">
              {approvals.map((a) => (
                <ApprovalCard key={a.id} a={a} onDone={() => void pending.reload()} />
              ))}
              {unsent.filter((o) => o.status !== 'sent').map(bubble)}
            </ScrollView>
          ) : null}
        </>
      )}
      <View style={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: typing ? 8 : Math.max(insets.bottom, 10), gap: 8 }}>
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
        {/* not over the terminal: the CLI lists them itself, and the strip would resize it */}
        {view === 'chat' ? <SubagentStrip key={id} agentId={id} said={agent?.subagentsRunning ?? 0} typing={typing} /> : null}
        <ImageTray images={images} />
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 6, padding: 6, paddingLeft: 16, borderRadius: 26, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', backgroundColor: 'rgba(29,34,37,0.92)' }}>
          {voice.state !== 'idle' ? (
            <VoiceBar voice={voice} />
          ) : (
            <>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder={ended ? 'Message (resumes it)' : working ? 'Message (sent when its turn ends)' : 'Message'}
            placeholderTextColor={colors.faint}
            accessibilityLabel="Message"
            multiline
            style={{ flex: 1, maxHeight: 130, minHeight: 40, paddingTop: 10, paddingBottom: 10, color: colors.ink, fontSize: 16 }}
          />
          <AttachButton images={images} />
          <IconButton label="Record a voice message" size={40} onPress={voice.start}>
            <MicIcon size={18} />
          </IconButton>
          {something ? (
            <IconButton label="Send later" size={40} onPress={openLater}>
              <ClockIcon size={18} />
            </IconButton>
          ) : null}
          {something || !working ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Send"
              accessibilityHint="Hold to send it later"
              hitSlop={4}
              onPress={send}
              onLongPress={openLater}
              style={({ pressed }) => ({ width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.ink, opacity: pressed || !ready ? 0.5 : 1 })}
            >
              <SendIcon size={18} color={colors.bg} width={2.4} />
            </Pressable>
          ) : (
            <IconButton label="Stop the agent" filled size={40} onPress={() => void act('stop')}>
              <View style={{ width: 12, height: 12, borderRadius: 2, backgroundColor: colors.bg }} />
            </IconButton>
          )}
            </>
          )}
        </View>
      </View>
      {laterOpen ? <LaterSheet text={text.trim() || 'A picture'} onPick={(at) => void later(at)} onClose={() => setLaterOpen(false)} /> : null}
    </KeyboardAvoidingView>
  )
}

export default paired(AgentScreen)

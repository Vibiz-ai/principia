/**
 * Home: every agent is a chat (Grok Bot / OpenBot). "Needs you" on top with one action per item, then the pinned
 * chats, then the agents by status (Orca): working, then the rest. A row's preview is what the agent does right now.
 * Drag a row to the left when you are done with it: it leaves the list until something new happens in it.
 */
import { stateNote } from '@principia/link/live'
import { chatStatus, isFinishedNews, STATUS_COLOR, STATUS_LABEL } from '@principia/link/status'
import { TERMINAL_AGENT_STATES, type Agent, type Approval, type InboxItem, type InboxKind } from '@principia/protocol'
import { router } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Pressable, RefreshControl, SectionList, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { canClear, hideMarked, stillMarked } from '../src/lib/cleared.ts'
import { splitPinned } from '../src/lib/pins.ts'
import { needsPresence } from '../src/lib/presence.ts'
import { countLabel } from '../src/lib/subagents.ts'
import { setBadge } from '../src/native/push.ts'
import { useChatMenu } from '../src/state/chatMenu.ts'
import { useDecide } from '../src/state/decide.ts'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon, PlusIcon, SearchIcon, XIcon } from '../src/ui/icons.tsx'
import { Avatar, Empty, ErrorLine, IconButton, Kicker, s } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { SwipeDone } from '../src/ui/SwipeDone.tsx'
import { ago, colors, fonts } from '../src/ui/theme.ts'

/** Inbox kinds that ask for a decision or an answer: shown with a white chip. */
const ASKS: InboxKind[] = ['approval', 'needs_input', 'peer_request']

type Row =
  | { kind: 'need'; item: InboxItem; agent: Agent | undefined; approval: Approval | undefined }
  | { kind: 'agent'; agent: Agent; project: string; workers: number }

function Home() {
  const { client, pairing, connected } = useReady()
  const insets = useSafeAreaInsets()
  const drawer = useDrawer()
  const [query, setQuery] = useState<string | null>(null)

  const q = useQuery(
    async () => {
      const [inbox, approvals, agents, pinned, projects] = await Promise.all([
        client.cmd('inbox.list', { unresolvedOnly: true, limit: 200 }),
        client.cmd('approval.list', { status: ['pending'], limit: 200 }),
        client.cmd('agent.list', { limit: 200 }),
        // pinned chats stay on top however old they are
        client.cmd('agent.list', { pinned: true, limit: 200 }),
        client.cmd('project.list', {}),
      ])
      const recent = new Set(agents.items.map((a) => a.id))
      return {
        inbox: inbox.items,
        approvals: new Map(approvals.items.map((a) => [a.id, a])),
        agents: [...agents.items, ...pinned.items.filter((a) => !recent.has(a.id))],
        projects: new Map(projects.items.map((p) => [p.id, p.name])),
      }
    },
    ['inbox', 'approval', 'agent', 'project'],
  )
  const reload = useCallback(() => void q.reload(), [q.reload])
  const { decide, busy } = useDecide(reload)

  // chats and asks marked done here: off the list at once, with a few seconds to undo
  const [marks, setMarks] = useState<ReadonlySet<string>>(new Set())
  const [undo, setUndo] = useState<{ id: string; name: string } | null>(null)
  const [dragging, setDragging] = useState(false)
  const unmark = (id: string) => setMarks((m) => new Set([...m].filter((x) => x !== id)))
  useEffect(() => {
    if (q.data) setMarks((m) => (m.size ? stillMarked(m, q.data!.agents, q.data!.inbox) : m))
  }, [q.data])
  useEffect(() => {
    if (!undo) return
    const t = setTimeout(() => setUndo(null), 6000)
    return () => clearTimeout(t)
  }, [undo])
  const mark = async (id: string, run: () => Promise<unknown>) => {
    setMarks((m) => new Set(m).add(id))
    try {
      await run()
      reload()
      // the list says so itself by now; a chat that already has news must not stay hidden
      setTimeout(() => unmark(id), 4000)
      return true
    } catch (e) {
      unmark(id)
      Alert.alert('Not cleared', e instanceof Error ? e.message : String(e))
      return false
    }
  }
  const done = async (a: Agent) => {
    if (await mark(a.id, () => client.cmd('agent.clear', { agentId: a.id }))) setUndo({ id: a.id, name: a.name })
  }
  const bringBack = async (id: string) => {
    setUndo(null)
    try {
      await client.cmd('agent.clear', { agentId: id, cleared: false })
    } catch (e) {
      Alert.alert('Not brought back', e instanceof Error ? e.message : String(e))
    }
    unmark(id)
    reload()
  }
  const chatMenu = useChatMenu(reload, (a) => void done(a))

  // seen on screen = read; the badge counts what is still unresolved
  const marked = useRef(new Set<string>())
  useEffect(() => {
    if (!q.data) return
    void setBadge(q.data.inbox.length)
    const unread = q.data.inbox.filter((i) => !i.readAt && !marked.current.has(i.id)).map((i) => i.id)
    if (unread.length === 0) return
    for (const id of unread) marked.current.add(id)
    client.cmd('inbox.read', { itemIds: unread }).catch(() => {})
  }, [q.data, client])

  const sections = useMemo(() => {
    if (!q.data) return []
    const d = { ...q.data, ...hideMarked(marks, q.data.agents, q.data.inbox, !!query) }
    const byId = new Map(d.agents.map((a) => [a.id, a]))
    const workers = new Map<string, number>()
    for (const a of d.agents) if (a.parentId && !TERMINAL_AGENT_STATES.includes(a.state)) workers.set(a.parentId, (workers.get(a.parentId) ?? 0) + 1)
    const match = (t: string) => !query || t.toLowerCase().includes(query.toLowerCase())

    const needs: Row[] = d.inbox
      // a finished turn is not a question: the chat is below, with its green check
      .filter((i) => {
        const a = i.agentId ? byId.get(i.agentId) : undefined
        return !a || !(isFinishedNews(i) || (i.kind === 'failed' && chatStatus(a) !== 'failed'))
      })
      .filter((i) => match(`${i.title} ${i.body} ${i.agentId ? byId.get(i.agentId)?.name ?? '' : ''}`))
      .sort((a, b) => Number(ASKS.includes(b.kind)) - Number(ASKS.includes(a.kind)) || b.createdAt.localeCompare(a.createdAt))
      .map((item) => ({ kind: 'need', item, agent: item.agentId ? byId.get(item.agentId) : undefined, approval: item.approvalId ? d.approvals.get(item.approvalId) : undefined }))

    const matching = d.agents.filter((a) => match(`${a.name} ${d.projects.get(a.projectId) ?? ''} ${a.stateDetail ?? ''}`))
    // a pinned chat shows in Pinned only (a pinned worker too); the rest by status below
    const { pinned } = splitPinned(matching)
    // a chat that needs you shows once, up there (again below only while it works)
    const asking = new Set(needs.map((n) => (n.kind === 'need' ? n.item.agentId : null)))
    const top = matching.filter((a) => !a.parentId && !a.pinnedAt && (!asking.has(a.id) || chatStatus(a) === 'working'))
    const row = (a: Agent): Row => ({ kind: 'agent', agent: a, project: d.projects.get(a.projectId) ?? '', workers: workers.get(a.id) ?? 0 })
    const isLive = (a: Agent) => chatStatus(a) === 'working' || a.state === 'needs_permission'
    // it just asked something: up there at once, its own item comes a minute later
    const replies = top.filter((a) => chatStatus(a) === 'reply' && !a.clearedAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const live = top.filter((a) => isLive(a) && !replies.includes(a)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const rest = top
      .filter((a) => !isLive(a) && !replies.includes(a))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 30)

    const out: Array<{ key: string; title: string; data: Row[] }> = []
    const all = [...needs, ...replies.map(row)]
    if (all.length) out.push({ key: 'needs', title: `Needs you · ${all.length}`, data: all })
    if (pinned.length) out.push({ key: 'pinned', title: `Pinned · ${pinned.length}`, data: pinned.map(row) })
    if (live.length) out.push({ key: 'live', title: `Working · ${live.length}`, data: live.map(row) })
    if (rest.length) out.push({ key: 'rest', title: 'Earlier', data: rest.map(row) })
    return out
  }, [q.data, query, marks])

  const working = q.data?.agents.filter((a) => chatStatus(a) === 'working').length ?? 0
  const spent = q.data?.agents.reduce((n, a) => n + a.costUsdToday, 0) ?? 0

  /** done with what asks: its whole chat, or the item alone when it has none (or the chat works on something else) */
  const clear = (item: InboxItem, agent: Agent | undefined) => (agent && canClear(agent) ? done(agent) : mark(item.id, () => client.cmd('inbox.resolve', { itemId: item.id })))

  const renderNeed = (r: Extract<Row, { kind: 'need' }>) => {
    const { item, agent, approval } = r
    const name = agent?.name ?? item.title
    const what = agent ? (item.kind === 'needs_input' && item.body) || item.title : item.body || item.kind.replace('_', ' ')
    const open = () => (item.approvalId ? router.push(`/approval/${item.approvalId}`) : item.agentId ? router.push(`/agent/${item.agentId}`) : undefined)
    let chip: { label: string; run: () => void; busy?: boolean }
    if (approval) chip = { label: needsPresence(approval) ? 'Approve ·  Face ID' : 'Approve', run: () => void decide(approval, 'approve'), busy: busy === approval.id }
    else if (item.kind === 'needs_input' || item.kind === 'peer_request') chip = { label: 'Answer', run: open }
    else chip = { label: 'Clear', run: () => void clear(item, agent) }
    const strong = ASKS.includes(item.kind)
    const body = (
      <Pressable onPress={open} onLongPress={() => (agent ? chatMenu(agent, { withOpen: true }) : undefined)} style={({ pressed }) => [rowStyle, pressed && { opacity: 0.7 }]}>
        <Avatar name={name} image={agent?.avatar} status={strong ? 'reply' : agent ? chatStatus(agent) : item.kind === 'failed' ? 'failed' : 'reply'} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
            <Text style={[s.title, { flexShrink: 1 }]} numberOfLines={1}>
              {name}
            </Text>
            <Text style={[s.muted, { fontSize: 12 }]}>{ago(item.createdAt)}</Text>
          </View>
          <Text style={[s.muted, { color: strong ? colors.soft : colors.muted }]} numberOfLines={2}>
            {what}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${chip.label}: ${item.title}`}
          onPress={chip.busy ? undefined : chip.run}
          hitSlop={6}
          style={({ pressed }) => ({
            height: 34,
            paddingHorizontal: 14,
            borderRadius: 17,
            justifyContent: 'center',
            opacity: pressed || chip.busy ? 0.6 : 1,
            ...(strong ? { backgroundColor: colors.ink } : { backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine }),
          })}
        >
          <Text style={{ fontSize: 13, fontWeight: '600', color: strong ? colors.bg : colors.ink }}>{chip.busy ? '…' : chip.label}</Text>
        </Pressable>
      </Pressable>
    )
    // an approval is decided, not cleared
    if (item.approvalId) return body
    return (
      <SwipeDone name={name} onDone={() => void clear(item, agent)} onDragging={setDragging}>
        {body}
      </SwipeDone>
    )
  }

  const renderAgent = (r: Extract<Row, { kind: 'agent' }>) => {
    const a = r.agent
    const now = stateNote(a)
    const body = (
      <Pressable onPress={() => router.push(`/agent/${a.id}`)} onLongPress={() => chatMenu(a, { withOpen: true })} style={({ pressed }) => [rowStyle, pressed && { opacity: 0.7 }]}>
        <Avatar name={a.name} image={a.avatar} status={chatStatus(a)} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
            <Text style={[s.title, { flexShrink: 1 }]} numberOfLines={1}>
              {a.name}
            </Text>
            <Text style={[s.muted, { fontSize: 12 }]}>{ago(a.lastEventAt ?? a.updatedAt)}</Text>
          </View>
          <Text style={s.muted} numberOfLines={1}>
            <Text style={{ color: STATUS_COLOR[chatStatus(a)] }}>{STATUS_LABEL[chatStatus(a)]}</Text>
            {now ? ' · ' : ''}
            <Text style={{ fontFamily: a.state === 'busy' ? fonts.mono : undefined, fontSize: a.state === 'busy' ? 12 : 13 }}>{now}</Text>
          </Text>
          <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
            {r.project}
            {a.origin.kind === 'routine' ? ' · routine' : ''}
            {r.workers ? ` · ${r.workers} worker${r.workers > 1 ? 's' : ''}` : ''}
            {a.subagentsRunning > 0 ? ` · ${countLabel(a.subagentsRunning)}` : ''}
            {a.costUsdToday > 0 ? ` · $${a.costUsdToday.toFixed(2)}` : ''}
          </Text>
        </View>
      </Pressable>
    )
    // a pinned chat is kept on purpose, a working one is not done
    if (a.pinnedAt || a.clearedAt || !canClear(a)) return body
    return (
      <SwipeDone name={a.name} onDone={() => void done(a)} onDragging={setDragging}>
        {body}
      </SwipeDone>
    )
  }

  return (
    <View style={[s.screen, { paddingTop: insets.top }]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingTop: 8, paddingBottom: 6 }}>
        <IconButton label="Open menu" onPress={drawer.open}>
          <MenuIcon size={20} />
        </IconButton>
        {query === null ? (
          <Pressable
            accessibilityRole="search"
            onPress={() => setQuery('')}
            style={{ flex: 1, height: 44, borderRadius: 22, backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14 }}
          >
            <SearchIcon size={17} color={colors.muted} />
            <Text style={{ fontSize: 15, color: colors.muted }}>Search</Text>
          </Pressable>
        ) : (
          <View style={{ flex: 1, height: 44, borderRadius: 22, backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine, flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 14, paddingRight: 6 }}>
            <SearchIcon size={17} color={colors.muted} />
            <TextInput
              autoFocus
              value={query}
              onChangeText={setQuery}
              placeholder="Search agents and asks"
              placeholderTextColor={colors.faint}
              accessibilityLabel="Search"
              style={{ flex: 1, color: colors.ink, fontSize: 15 }}
            />
            <Pressable accessibilityLabel="Close search" onPress={() => setQuery(null)} hitSlop={8} style={{ padding: 6 }}>
              <XIcon size={16} color={colors.muted} />
            </Pressable>
          </View>
        )}
        <IconButton label="New agent" filled onPress={() => router.push('/new')}>
          <PlusIcon size={20} color={colors.bg} width={2.2} />
        </IconButton>
      </View>
      <SectionList
        sections={sections}
        keyExtractor={(r) => (r.kind === 'need' ? r.item.id : r.agent.id)}
        scrollEnabled={!dragging}
        stickySectionHeadersEnabled={false}
        refreshControl={<RefreshControl refreshing={q.loading && !!q.data} onRefresh={reload} tintColor={colors.ink} />}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 24 }}
        ListHeaderComponent={
          <View style={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', paddingTop: 6 }}>
            <Text accessibilityRole="header" style={[s.display, { flexShrink: 1 }]} numberOfLines={1}>
              {pairing.serverName}
            </Text>
            <Text style={[s.muted, { fontSize: 12 }]}>
              {connected ? `${working} working${spent > 0 ? ` · $${spent.toFixed(2)} today` : ''}` : 'offline'}
            </Text>
          </View>
        }
        renderSectionHeader={({ section }) => <Kicker text={section.title} />}
        renderItem={({ item }) => (item.kind === 'need' ? renderNeed(item) : renderAgent(item))}
        ListEmptyComponent={
          q.data ? (
            <Empty text={query ? 'Nothing matches.' : 'No agents yet. Tap + to start one.'} />
          ) : (
            <ErrorLine text={q.error} />
          )
        }
        ListFooterComponent={q.data ? <ErrorLine text={q.error} /> : undefined}
      />
      {undo ? (
        <View style={{ position: 'absolute', left: 16, right: 16, bottom: insets.bottom + 12, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 50, paddingLeft: 18, paddingRight: 6, borderRadius: 25, backgroundColor: colors.raised, borderWidth: 1, borderColor: colors.glassLine }}>
          <Text style={{ flex: 1, fontSize: 14, color: colors.soft }} numberOfLines={1}>
            Done: {undo.name}
          </Text>
          <Pressable accessibilityRole="button" accessibilityLabel={`Undo: ${undo.name}`} onPress={() => void bringBack(undo.id)} style={{ paddingHorizontal: 14, height: 40, justifyContent: 'center' }}>
            <Text style={{ fontSize: 14, fontWeight: '600', color: colors.ink }}>Undo</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  )
}

const rowStyle = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 12, paddingVertical: 10 }

export default paired(Home)

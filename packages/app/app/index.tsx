/**
 * Home: every agent is a chat (Grok Bot / OpenBot). "Needs you" on top with one action per item, then the pinned
 * chats, then the agents by status (Orca): working, then done. A row's preview is what the agent does right now.
 */
import { isIdleNotice, stateNote } from '@principia/link/live'
import { TERMINAL_AGENT_STATES, type Agent, type Approval, type InboxItem, type InboxKind } from '@principia/protocol'
import { router } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Pressable, RefreshControl, SectionList, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { splitPinned } from '../src/lib/pins.ts'
import { needsPresence } from '../src/lib/presence.ts'
import { setBadge } from '../src/native/push.ts'
import { useChatMenu } from '../src/state/chatMenu.ts'
import { useDecide } from '../src/state/decide.ts'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon, PlusIcon, SearchIcon, XIcon } from '../src/ui/icons.tsx'
import { Avatar, Empty, ErrorLine, IconButton, Kicker, s } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { ago, colors, fonts, STATE_COLOR, STATE_LABEL } from '../src/ui/theme.ts'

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
  const chatMenu = useChatMenu(reload)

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
    const d = q.data
    const byId = new Map(d.agents.map((a) => [a.id, a]))
    const workers = new Map<string, number>()
    for (const a of d.agents) if (a.parentId && !TERMINAL_AGENT_STATES.includes(a.state)) workers.set(a.parentId, (workers.get(a.parentId) ?? 0) + 1)
    const match = (t: string) => !query || t.toLowerCase().includes(query.toLowerCase())

    const needs: Row[] = d.inbox
      .filter((i) => match(`${i.title} ${i.body} ${i.agentId ? byId.get(i.agentId)?.name ?? '' : ''}`))
      .sort((a, b) => Number(ASKS.includes(b.kind)) - Number(ASKS.includes(a.kind)) || b.createdAt.localeCompare(a.createdAt))
      .map((item) => ({ kind: 'need', item, agent: item.agentId ? byId.get(item.agentId) : undefined, approval: item.approvalId ? d.approvals.get(item.approvalId) : undefined }))

    const matching = d.agents.filter((a) => match(`${a.name} ${d.projects.get(a.projectId) ?? ''} ${a.stateDetail ?? ''}`))
    // a pinned chat shows in Pinned only (a pinned worker too); the rest by status below
    const { pinned } = splitPinned(matching)
    // a chat that needs you shows once, up there (again below only while it works)
    const asking = new Set(needs.map((n) => (n.kind === 'need' ? n.item.agentId : null)))
    const top = matching.filter((a) => !a.parentId && !a.pinnedAt && (!asking.has(a.id) || a.state === 'busy' || a.state === 'compacting'))
    const row = (a: Agent): Row => ({ kind: 'agent', agent: a, project: d.projects.get(a.projectId) ?? '', workers: workers.get(a.id) ?? 0 })
    const live = top.filter((a) => !TERMINAL_AGENT_STATES.includes(a.state) && a.state !== 'idle').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const rest = top
      .filter((a) => TERMINAL_AGENT_STATES.includes(a.state) || a.state === 'idle')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 30)

    const out: Array<{ key: string; title: string; data: Row[] }> = []
    if (needs.length) out.push({ key: 'needs', title: `Needs you · ${needs.length}`, data: needs })
    if (pinned.length) out.push({ key: 'pinned', title: `Pinned · ${pinned.length}`, data: pinned.map(row) })
    if (live.length) out.push({ key: 'live', title: `Working · ${live.length}`, data: live.map(row) })
    if (rest.length) out.push({ key: 'rest', title: 'Earlier', data: rest.map(row) })
    return out
  }, [q.data, query])

  const working = q.data?.agents.filter((a) => a.state === 'busy' || a.state === 'compacting').length ?? 0
  const spent = q.data?.agents.reduce((n, a) => n + a.costUsdToday, 0) ?? 0

  const resolve = async (item: InboxItem) => {
    try {
      await client.cmd('inbox.resolve', { itemId: item.id })
      reload()
    } catch (e) {
      Alert.alert('Not cleared', e instanceof Error ? e.message : String(e))
    }
  }

  const renderNeed = (r: Extract<Row, { kind: 'need' }>) => {
    const { item, agent, approval } = r
    const name = agent?.name ?? item.title
    const what = isIdleNotice(item.body) ? 'Finished its turn, waiting for you' : agent ? item.title : item.body || item.kind.replace('_', ' ')
    const open = () => (item.approvalId ? router.push(`/approval/${item.approvalId}`) : item.agentId ? router.push(`/agent/${item.agentId}`) : undefined)
    let chip: { label: string; run: () => void; busy?: boolean }
    if (approval) chip = { label: needsPresence(approval) ? 'Approve ·  Face ID' : 'Approve', run: () => void decide(approval, 'approve'), busy: busy === approval.id }
    else if (item.kind === 'needs_input' || item.kind === 'peer_request') chip = { label: 'Answer', run: open }
    else chip = { label: 'Clear', run: () => void resolve(item) }
    const strong = ASKS.includes(item.kind)
    return (
      <Pressable onPress={open} onLongPress={() => void resolve(item)} style={({ pressed }) => [rowStyle, pressed && { opacity: 0.7 }]}>
        <Avatar name={name} image={agent?.avatar} state={agent?.state ?? (item.kind === 'failed' ? 'failed' : 'needs_input')} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
            <Text style={s.title} numberOfLines={1}>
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
  }

  const renderAgent = (r: Extract<Row, { kind: 'agent' }>) => {
    const a = r.agent
    const now = stateNote(a)
    return (
      <Pressable onPress={() => router.push(`/agent/${a.id}`)} onLongPress={() => chatMenu(a, { withOpen: true })} style={({ pressed }) => [rowStyle, pressed && { opacity: 0.7 }]}>
        <Avatar name={a.name} image={a.avatar} state={a.state} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
            <Text style={[s.title, { flexShrink: 1 }]} numberOfLines={1}>
              {a.name}
            </Text>
            <Text style={[s.muted, { fontSize: 12 }]}>{ago(a.lastEventAt ?? a.updatedAt)}</Text>
          </View>
          <Text style={s.muted} numberOfLines={1}>
            <Text style={{ color: STATE_COLOR[a.state] }}>{STATE_LABEL[a.state]}</Text>
            {now ? ' · ' : ''}
            <Text style={{ fontFamily: a.state === 'busy' ? fonts.mono : undefined, fontSize: a.state === 'busy' ? 12 : 13 }}>{now}</Text>
          </Text>
          <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
            {r.project}
            {a.origin.kind === 'routine' ? ' · routine' : ''}
            {r.workers ? ` · ${r.workers} worker${r.workers > 1 ? 's' : ''}` : ''}
            {a.costUsdToday > 0 ? ` · $${a.costUsdToday.toFixed(2)}` : ''}
          </Text>
        </View>
      </Pressable>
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
    </View>
  )
}

const rowStyle = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 12, paddingVertical: 10 }

export default paired(Home)

/**
 * The Library: what agents produced, newest first, by day. Each finished agent's report (first lines) with the links
 * it left as chips (pull requests, issues, pages) that open in the browser; tap a row for the chat. Filter by project.
 */
import { chatStatus } from '@principia/link/status'
import type { LibraryItem } from '@principia/protocol'
import { router } from 'expo-router'
import { useMemo, useState } from 'react'
import { Alert, Linking, Pressable, RefreshControl, ScrollView, SectionList, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { byDay, groupByAgent, preview, type LibraryEntry } from '../src/lib/library.ts'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon } from '../src/ui/icons.tsx'
import { Button, Chip, Empty, ErrorLine, IconButton, Kicker, s, StatusIcon } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { clock, colors } from '../src/ui/theme.ts'

const PAGE = 40

function Library() {
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const drawer = useDrawer()
  const [projectId, setProjectId] = useState<string | null>(null)
  const [more, setMore] = useState<{ items: LibraryItem[]; next: string | null } | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)

  const projects = useQuery(async () => (await client.cmd('project.list', {})).items, ['project'])
  const first = useQuery(
    async () => {
      setMore(null)
      return client.cmd('library.list', { limit: PAGE, ...(projectId ? { projectId } : {}) })
    },
    [],
    [projectId],
  )
  const names = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p.name])), [projects.data])
  const items = useMemo(() => [...(first.data?.items ?? []), ...(more?.items ?? [])], [first.data, more])
  const next = more ? more.next : (first.data?.next ?? null)
  const sections = useMemo(() => byDay(groupByAgent(items)), [items])

  const loadMore = async () => {
    if (!next || loadingMore) return
    setLoadingMore(true)
    try {
      const r = await client.cmd('library.list', { limit: PAGE, before: next, ...(projectId ? { projectId } : {}) })
      setMore((m) => ({ items: [...(m?.items ?? []), ...r.items], next: r.next }))
    } catch (e) {
      Alert.alert('Not loaded', e instanceof Error ? e.message : String(e))
    } finally {
      setLoadingMore(false)
    }
  }

  const open = (url: string) => void Linking.openURL(url).catch(() => Alert.alert('Not opened', url))

  const row = (e: LibraryEntry) => (
    <Pressable key={e.agentId} onPress={() => router.push(`/agent/${e.agentId}`)} style={({ pressed }) => ({ flexDirection: 'row', gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)', opacity: pressed ? 0.7 : 1 })}>
      <View style={{ paddingTop: 6 }}>
        <StatusIcon status={chatStatus({ state: e.state })} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
          <Text style={[s.title, { flexShrink: 1 }]} numberOfLines={1}>
            {e.agentName}
          </Text>
          <Text style={[s.muted, { fontSize: 12 }]}>{clock(e.at)}</Text>
        </View>
        <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
          {names.get(e.projectId) ?? ''}
          {e.branch ? ` · ${e.branch}` : ''}
          {e.state === 'failed' ? ' · failed' : ''}
        </Text>
        {e.report ? (
          <Text style={{ fontSize: 14, lineHeight: 20, color: colors.soft }} numberOfLines={3}>
            {preview(e.report)}
          </Text>
        ) : null}
        {e.links.length ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingTop: 4 }}>
            {e.links.map((l) => (
              <Pressable
                key={l.url}
                accessibilityRole="link"
                accessibilityLabel={`Open ${l.title}`}
                onPress={() => open(l.url)}
                style={({ pressed }) => ({ maxWidth: '100%', height: 30, paddingHorizontal: 12, borderRadius: 15, justifyContent: 'center', backgroundColor: pressed ? 'rgba(255,255,255,0.12)' : colors.glass, borderWidth: 1, borderColor: colors.glassLine })}
              >
                <Text style={{ fontSize: 12.5, fontWeight: '500', color: colors.ink }} numberOfLines={1}>
                  {l.title}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    </Pressable>
  )

  return (
    <View style={[s.screen, { paddingTop: insets.top }]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 }}>
        <IconButton label="Open menu" onPress={drawer.open}>
          <MenuIcon size={20} />
        </IconButton>
      </View>
      <SectionList
        sections={sections}
        keyExtractor={(e) => e.agentId}
        stickySectionHeadersEnabled={false}
        refreshControl={<RefreshControl refreshing={first.loading && !!first.data} onRefresh={() => void first.reload()} tintColor={colors.ink} />}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 24 }}
        ListHeaderComponent={
          <View>
            <Text accessibilityRole="header" style={s.display}>
              Library
            </Text>
            <Text style={[s.muted, { paddingTop: 2, paddingBottom: 12 }]}>What your agents made: reports, pull requests, links.</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              <Chip label="All" on={projectId === null} onPress={() => setProjectId(null)} />
              {(projects.data ?? []).map((p) => (
                <Chip key={p.id} label={p.name} on={projectId === p.id} onPress={() => setProjectId(p.id)} />
              ))}
            </ScrollView>
            <ErrorLine text={first.error} />
          </View>
        }
        renderSectionHeader={({ section }) => <Kicker text={section.title} />}
        renderItem={({ item }) => row(item)}
        ListEmptyComponent={first.data ? <Empty text="Nothing yet. Finished agents’ reports and links show here." /> : undefined}
        ListFooterComponent={next ? <Button kind="secondary" small title="Load more" busy={loadingMore} onPress={() => void loadMore()} style={{ alignSelf: 'center', marginTop: 16 }} /> : undefined}
      />
    </View>
  )
}

export default paired(Library)

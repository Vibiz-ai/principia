/**
 * Sessions: every Claude Code and Codex session the server knows (its own, and those the Mac sent), searched as you
 * type. Chips narrow to one CLI or one machine. Tap a row for the conversation and Continue (docs/SESSIONS.md).
 */
import type { SessionHit } from '@principia/protocol'
import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { FlatList, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ALL, filterChips, filterId, keyToParam, metaLine, placeOf, searchArgs, snippetSegments, type SessionFilter } from '../src/lib/sessions.ts'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon, SearchIcon, XIcon } from '../src/ui/icons.tsx'
import { Chip, Empty, ErrorLine, IconButton, s } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { colors } from '../src/ui/theme.ts'

const DEBOUNCE_MS = 300
/** while the server's first pass runs, look again this often */
const INDEXING_POLL_MS = 3000

function Snippet({ text }: { text: string }) {
  const parts = useMemo(() => snippetSegments(text), [text])
  if (!parts.length) return null
  return (
    <Text style={{ fontSize: 14, lineHeight: 20, color: colors.soft }} numberOfLines={3}>
      {parts.map((p, i) =>
        p.hit ? (
          <Text key={i} style={{ fontWeight: '700', color: colors.ink }}>
            {p.text}
          </Text>
        ) : (
          p.text
        ),
      )}
    </Text>
  )
}

function Sessions() {
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const drawer = useDrawer()
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<SessionFilter>(ALL)
  const [pulling, setPulling] = useState(false)

  useEffect(() => {
    const t = setTimeout(() => setQuery(text), DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [text])

  const machines = useQuery(async () => (await client.cmd('session.machines', {})).items, [])
  const fid = filterId(filter)
  const results = useQuery(async () => client.cmd('session.search', searchArgs(query, filter)), [], [query, fid])
  const chips = useMemo(() => filterChips(machines.data ?? []), [machines.data])
  const indexing = results.data?.indexing ?? false
  const items = results.data?.items ?? []

  // the first index is still running: results grow, so look again until it is done
  const { reload } = results
  useEffect(() => {
    if (!indexing) return
    const t = setTimeout(() => void reload(), INDEXING_POLL_MS)
    return () => clearTimeout(t)
  }, [indexing, results.data, reload])

  const refresh = async () => {
    setPulling(true)
    try {
      await Promise.all([results.reload(), machines.reload()])
    } finally {
      setPulling(false)
    }
  }

  const row = (h: SessionHit) => {
    const place = placeOf(h)
    return (
      <Pressable
        onPress={() => router.push(`/session/${keyToParam(h.key)}`)}
        accessibilityRole="button"
        accessibilityLabel={h.title || 'Untitled session'}
        style={({ pressed }) => ({ paddingVertical: 12, gap: 4, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)', opacity: pressed ? 0.7 : 1 })}
      >
        <Text style={s.title} numberOfLines={1}>
          {h.title || 'Untitled session'}
        </Text>
        <Snippet text={h.snippet} />
        <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
          {place ? `${place} · ` : ''}
          {metaLine(h)}
          {h.agentId ? ' · agent' : ''}
        </Text>
      </Pressable>
    )
  }

  const empty = !results.data
    ? undefined
    : query.trim()
      ? <Empty text={indexing ? 'Nothing yet. Still reading sessions…' : `No session matches “${query.trim()}”.`} />
      : indexing
        ? undefined
        : <Empty text="No sessions yet. Claude Code and Codex sessions on the server, and those your Mac sends, show here." />

  return (
    <View style={[s.screen, { paddingTop: insets.top }]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 }}>
        <IconButton label="Open menu" onPress={drawer.open}>
          <MenuIcon size={20} />
        </IconButton>
      </View>
      <FlatList
        data={items}
        keyExtractor={(h) => h.key}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={<RefreshControl refreshing={pulling} onRefresh={() => void refresh()} tintColor={colors.ink} />}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 24 }}
        ListHeaderComponent={
          <View>
            <Text accessibilityRole="header" style={s.display}>
              Sessions
            </Text>
            <Text style={[s.muted, { paddingTop: 2, paddingBottom: 12 }]}>Every Claude Code and Codex session: find one, pick it up again.</Text>
            <View style={{ height: 44, borderRadius: 22, backgroundColor: colors.glass, borderWidth: 1, borderColor: colors.glassLine, flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 14, paddingRight: 6, marginBottom: 10 }}>
              <SearchIcon size={17} color={colors.muted} />
              <TextInput
                value={text}
                onChangeText={setText}
                placeholder="Search sessions"
                placeholderTextColor={colors.faint}
                accessibilityLabel="Search sessions"
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                onSubmitEditing={() => setQuery(text)}
                style={{ flex: 1, color: colors.ink, fontSize: 15 }}
              />
              {text ? (
                <Pressable accessibilityLabel="Clear search" onPress={() => setText('')} hitSlop={8} style={{ padding: 6 }}>
                  <XIcon size={16} color={colors.muted} />
                </Pressable>
              ) : null}
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8 }}>
              {chips.map((c) => (
                <Chip key={filterId(c.filter)} label={c.label} on={filterId(c.filter) === fid} onPress={() => setFilter(c.filter)} />
              ))}
            </ScrollView>
            <ErrorLine text={results.error} />
            {indexing ? <Text style={[s.muted, { paddingTop: 12 }]}>Still reading sessions…</Text> : null}
          </View>
        }
        renderItem={({ item }) => row(item)}
        ListEmptyComponent={empty}
      />
    </View>
  )
}

export default paired(Sessions)

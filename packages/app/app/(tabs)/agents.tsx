import { router } from 'expo-router'
import { FlatList, Pressable, RefreshControl, Text, View } from 'react-native'
import { useReady } from '../../src/state/session.tsx'
import { useQuery } from '../../src/state/useQuery.ts'
import { Card, Empty, ErrorLine, s, StateBadge } from '../../src/ui/kit.tsx'
import { ago, colors, STATE_ORDER } from '../../src/ui/theme.ts'

export default function Agents() {
  const { client } = useReady()
  const q = useQuery(async () => {
    const res = await client.cmd('agent.list', { limit: 200 })
    return [...res.items].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || b.updatedAt.localeCompare(a.updatedAt))
  }, ['agent'])
  return (
    <View style={s.screen}>
      <ErrorLine text={q.error} />
      <FlatList
        data={q.data ?? []}
        keyExtractor={(a) => a.id}
        refreshControl={<RefreshControl refreshing={q.loading && !!q.data} onRefresh={() => void q.reload()} tintColor={colors.brand} />}
        ListEmptyComponent={q.data ? <Empty text="No agents yet." /> : undefined}
        contentContainerStyle={{ paddingBottom: 24 }}
        renderItem={({ item: a }) => (
          <Pressable onPress={() => router.push(`/agent/${a.id}`)}>
            <Card>
              <View style={[s.row, { justifyContent: 'space-between' }]}>
                <Text style={s.title} numberOfLines={1}>
                  {a.parentId ? '↳ ' : ''}
                  {a.name}
                </Text>
                <StateBadge state={a.state} />
              </View>
              {a.stateDetail ? (
                <Text style={s.body} numberOfLines={2}>
                  {a.stateDetail}
                </Text>
              ) : null}
              <Text style={[s.muted, { marginTop: 6 }]}>
                {a.cli}
                {a.sandboxed ? ' · sandboxed' : ''} · {ago(a.updatedAt)} ago
                {a.costUsdToday > 0 ? ` · $${a.costUsdToday.toFixed(2)} today` : ''}
              </Text>
            </Card>
          </Pressable>
        )}
      />
    </View>
  )
}

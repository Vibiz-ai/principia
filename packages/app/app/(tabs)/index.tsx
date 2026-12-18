import type { Approval, InboxItem } from '@principia/protocol'
import { router } from 'expo-router'
import { useCallback, useEffect, useRef } from 'react'
import { FlatList, Pressable, RefreshControl, Text, View } from 'react-native'
import { needsPresence } from '../../src/lib/presence.ts'
import { setBadge } from '../../src/native/push.ts'
import { useDecide } from '../../src/state/decide.ts'
import { useReady } from '../../src/state/session.tsx'
import { useQuery } from '../../src/state/useQuery.ts'
import { Button, Card, Empty, ErrorLine, s } from '../../src/ui/kit.tsx'
import { ago, colors } from '../../src/ui/theme.ts'

/** The inbox is the source of truth; pending approvals are decided right on their card. */
export default function Inbox() {
  const { client } = useReady()
  const q = useQuery(
    async () => {
      const [inbox, approvals] = await Promise.all([client.cmd('inbox.list', { unresolvedOnly: true, limit: 200 }), client.cmd('approval.list', { status: ['pending'], limit: 200 })])
      return { items: inbox.items, approvals: new Map(approvals.items.map((a) => [a.id, a])) }
    },
    ['inbox', 'approval'],
  )
  const reload = useCallback(() => void q.reload(), [q.reload])
  const { decide, busy } = useDecide(reload)

  // seen on screen = read; the badge counts what is still unresolved
  const marked = useRef(new Set<string>())
  useEffect(() => {
    if (!q.data) return
    void setBadge(q.data.items.length)
    const unread = q.data.items.filter((i) => !i.readAt && !marked.current.has(i.id)).map((i) => i.id)
    if (unread.length === 0) return
    for (const id of unread) marked.current.add(id)
    client.cmd('inbox.read', { itemIds: unread }).catch(() => {})
  }, [q.data, client])

  const resolve = async (item: InboxItem) => {
    try {
      await client.cmd('inbox.resolve', { itemId: item.id })
      reload()
    } catch {}
  }

  const open = (item: InboxItem) => {
    if (item.approvalId) router.push(`/approval/${item.approvalId}`)
    else if (item.agentId) router.push(`/agent/${item.agentId}`)
  }

  return (
    <View style={s.screen}>
      <ErrorLine text={q.error} />
      <FlatList
        data={q.data?.items ?? []}
        keyExtractor={(i) => i.id}
        refreshControl={<RefreshControl refreshing={q.loading && !!q.data} onRefresh={reload} tintColor={colors.brand} />}
        ListEmptyComponent={q.data ? <Empty text="Nothing needs you." /> : undefined}
        contentContainerStyle={{ paddingBottom: 24 }}
        renderItem={({ item }) => {
          const a: Approval | undefined = item.approvalId ? q.data?.approvals.get(item.approvalId) : undefined
          return (
            <Pressable onPress={() => open(item)}>
              <Card style={!item.readAt ? { borderColor: colors.brand } : undefined}>
                <View style={[s.row, { justifyContent: 'space-between' }]}>
                  <Text style={[s.muted, { textTransform: 'uppercase' }]}>{item.kind.replace('_', ' ')}</Text>
                  <Text style={s.muted}>{ago(item.createdAt)}</Text>
                </View>
                <Text style={[s.title, { marginTop: 4 }]}>{item.title}</Text>
                {item.body ? (
                  <Text style={s.body} numberOfLines={4}>
                    {item.body}
                  </Text>
                ) : null}
                {a ? (
                  <View style={[s.row, { marginTop: 12 }]}>
                    <Button title={needsPresence(a) ? 'Approve with Face ID' : 'Approve'} onPress={() => void decide(a, 'approve')} busy={busy === a.id} style={{ flex: 1 }} />
                    <Button title="Deny" kind="secondary" onPress={() => void decide(a, 'deny')} disabled={busy === a.id} style={{ flex: 1 }} />
                  </View>
                ) : item.approvalId ? null : (
                  <View style={[s.row, { marginTop: 12, justifyContent: 'flex-end' }]}>
                    <Button title="Done" kind="secondary" onPress={() => void resolve(item)} />
                  </View>
                )}
              </Card>
            </Pressable>
          )
        }}
      />
    </View>
  )
}

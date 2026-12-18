import { Stack, useLocalSearchParams } from 'expo-router'
import { useCallback } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { needsPresence } from '../../src/lib/presence.ts'
import { useDecide } from '../../src/state/decide.ts'
import { useReady } from '../../src/state/session.tsx'
import { useQuery } from '../../src/state/useQuery.ts'
import { Button, Card, ErrorLine, s } from '../../src/ui/kit.tsx'
import { ago, colors } from '../../src/ui/theme.ts'

/** The whole approval, never cut: peer requests are untrusted text and must be read in full before deciding. */
export default function ApprovalScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const { client } = useReady()
  const q = useQuery(() => client.cmd('approval.get', { approvalId: id }), ['approval'], [id])
  const reload = useCallback(() => void q.reload(), [q.reload])
  const { decide, busy } = useDecide(reload)
  const a = q.data
  return (
    <ScrollView style={s.screen} contentContainerStyle={{ paddingBottom: 32 }}>
      <Stack.Screen options={{ title: a?.kind === 'peer_request' ? 'Request from a contact' : 'Approval' }} />
      <ErrorLine text={q.error} />
      {a ? (
        <>
          {a.kind === 'peer_request' ? (
            <Card style={{ borderColor: colors.warn }}>
              <Text style={[s.body, { color: colors.warn }]}>
                Untrusted text from someone else’s agent. If you approve, it runs in a sandbox that sees only the shared worktree and no secrets.
              </Text>
            </Card>
          ) : null}
          <Card>
            <Text style={s.title}>{a.title}</Text>
            <Text style={[s.muted, { marginTop: 4 }]}>
              {a.kind.replace('_', ' ')} · {a.status} · asked {ago(a.requestedAt)} ago{a.risky ? ' · risky' : ''}
            </Text>
            <Text style={[s.body, { marginTop: 10 }]} selectable>
              {a.detail}
            </Text>
            {a.cmd ? (
              <Text style={[s.mono, { marginTop: 10, color: colors.text }]} selectable>
                {a.cmd} {a.args != null ? JSON.stringify(a.args, null, 2) : ''}
              </Text>
            ) : null}
          </Card>
          {a.status === 'pending' ? (
            <View style={[s.row, { margin: 12 }]}>
              <Button title={needsPresence(a) ? 'Approve with Face ID' : 'Approve'} onPress={() => void decide(a, 'approve')} busy={busy === a.id} style={{ flex: 1 }} />
              <Button title="Deny" kind="secondary" onPress={() => void decide(a, 'deny')} disabled={busy === a.id} style={{ flex: 1 }} />
            </View>
          ) : (
            <Card>
              <Text style={s.muted}>
                {a.status}
                {a.decidedAt ? ` ${ago(a.decidedAt)} ago` : ''}
                {a.note ? ` · ${a.note}` : ''}
              </Text>
            </Card>
          )}
        </>
      ) : null}
    </ScrollView>
  )
}

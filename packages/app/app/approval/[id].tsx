/** The whole approval as a sheet, never cut: peer requests are untrusted text and must be read in full before deciding. */
import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useState } from 'react'
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { needsPresence } from '../../src/lib/presence.ts'
import { useDecide } from '../../src/state/decide.ts'
import { useReady } from '../../src/state/session.tsx'
import { useQuery } from '../../src/state/useQuery.ts'
import { Button, ErrorLine, Kicker, s } from '../../src/ui/kit.tsx'
import { paired } from '../../src/ui/Paired.tsx'
import { ago, colors, fonts } from '../../src/ui/theme.ts'

function ApprovalScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const q = useQuery(() => client.cmd('approval.get', { approvalId: id }), ['approval'], [id])
  const agent = useQuery(async () => (q.data?.agentId ? await client.cmd('agent.get', { agentId: q.data.agentId }) : null), ['agent'], [q.data?.agentId])
  const done = useCallback(() => {
    void q.reload()
    if (router.canGoBack()) router.back()
  }, [q.reload])
  const { decide, busy } = useDecide(done)
  const [note, setNote] = useState('')
  const a = q.data
  const peer = a?.kind === 'peer_request'
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.panel }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ alignItems: 'center', paddingTop: 8 }}>
        <View style={{ width: 40, height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.2)' }} />
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 16 }}>
        <ErrorLine text={q.error} />
        {a ? (
          <>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Kicker text={a.status === 'pending' ? 'Needs you' : a.status} style={{ flex: 1 }} />
              <Text style={[s.muted, { paddingTop: 10 }]}>{ago(a.requestedAt)} ago</Text>
            </View>
            <Text accessibilityRole="header" style={{ fontFamily: fonts.display, fontSize: 24, lineHeight: 31, color: colors.ink, marginTop: 6 }}>
              {a.title}
            </Text>
            {agent.data ? (
              <Pressable onPress={() => router.push(`/agent/${agent.data!.id}`)} hitSlop={6}>
                <Text style={[s.muted, { marginTop: 6, color: colors.soft }]}>From {agent.data.name} ›</Text>
              </Pressable>
            ) : null}
            {peer ? (
              <View style={{ marginTop: 14, padding: 14, borderRadius: 14, borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)' }}>
                <Text style={{ fontSize: 14, lineHeight: 20, color: colors.ink }}>
                  Untrusted text from someone else’s agent. If you approve, it runs in a sandbox that sees only the shared worktree and no secrets.
                </Text>
              </View>
            ) : null}
            {a.cmd ? (
              <View style={{ marginTop: 14, padding: 13, borderRadius: 14, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.bg }}>
                <Text style={{ fontFamily: fonts.mono, fontSize: 13, color: colors.ink }} selectable>
                  {a.cmd}
                  {a.args != null ? `\n${JSON.stringify(a.args, null, 2)}` : ''}
                </Text>
              </View>
            ) : null}
            <Text style={{ marginTop: 14, fontSize: 15, lineHeight: 23, color: colors.soft }} selectable>
              {a.detail}
            </Text>
            <View style={{ marginTop: 16, gap: 10 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={s.muted}>Kind</Text>
                <Text style={{ fontSize: 14, color: colors.soft }}>{a.kind.replace('_', ' ')}</Text>
              </View>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={s.muted}>Needs Face ID</Text>
                <Text style={{ fontSize: 14, color: colors.soft }}>{needsPresence(a) ? 'yes' : 'no'}</Text>
              </View>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={s.muted}>If nobody answers</Text>
                <Text style={{ fontSize: 14, color: colors.soft }}>expires {new Date(a.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Text>
              </View>
            </View>
            {a.status !== 'pending' ? (
              <Text style={[s.muted, { marginTop: 18 }]}>
                {a.status}
                {a.decidedAt ? ` ${ago(a.decidedAt)} ago` : ''}
                {a.note ? ` · ${a.note}` : ''}
              </Text>
            ) : null}
          </>
        ) : null}
      </ScrollView>
      {a?.status === 'pending' ? (
        <View style={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: Math.max(insets.bottom, 16), gap: 10 }}>
          <TextInput value={note} onChangeText={setNote} placeholder="Add a note for the agent…" placeholderTextColor={colors.faint} accessibilityLabel="Note for the agent" style={s.input} />
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Button title={note.trim() ? 'Deny and send' : 'Deny'} kind="secondary" onPress={() => void decide(a, 'deny', note)} disabled={busy === a.id} style={{ flex: 1 }} />
            <Button title={needsPresence(a) ? 'Approve · Face ID' : 'Approve'} onPress={() => void decide(a, 'approve', note)} busy={busy === a.id} style={{ flex: 1 }} />
          </View>
        </View>
      ) : null}
    </KeyboardAvoidingView>
  )
}

export default paired(ApprovalScreen)

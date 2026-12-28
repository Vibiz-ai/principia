/**
 * Everything this server is connected to, and where new connections are made:
 *  - Logins on the server (Claude Code, Codex, GitHub, vibiz): status, log in from here
 *  - Devices (phones, browsers): pair a new one with a QR or link, revoke
 *  - Coworkers (other people's Principia servers): invite, join with their invite, revoke
 *  - This server: how this phone reaches it
 */
import type { AccountInfo, AccountTool, Contact, Device, Invite, LoginSession } from '@principia/protocol'
import * as Clipboard from 'expo-clipboard'
import { useEffect, useState } from 'react'
import { Alert, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Share, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon } from '../src/ui/icons.tsx'
import { Button, ErrorLine, IconButton, Kicker, s, Tile } from '../src/ui/kit.tsx'
import { LoginCard, NAME, WHAT } from '../src/ui/LoginCard.tsx'
import { Machine } from '../src/ui/Machine.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { Qr } from '../src/ui/Qr.tsx'
import { ago, colors, fonts } from '../src/ui/theme.ts'

const rowStyle = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 12, paddingVertical: 13, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)' }

function errCode(e: unknown): string | null {
  return e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : null
}

function Line({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <View style={{ paddingVertical: 9, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)', gap: 3 }}>
      <Text style={s.muted}>{label}</Text>
      <Text style={{ fontSize: mono ? 13 : 15, fontFamily: mono ? fonts.mono : undefined, color: colors.ink }} selectable>
        {value}
      </Text>
    </View>
  )
}

/** A link or code to hand to someone: shown, copied, shared. */
function Handoff({ title, value, expiresAt, qr, note, onClose }: { title: string; value: string; expiresAt: string; qr?: boolean; note: string; onClose: () => void }) {
  const left = Math.max(0, Math.round((Date.parse(expiresAt) - Date.now()) / 60_000))
  return (
    <View style={{ marginTop: 10, padding: 16, gap: 12, borderRadius: 22, borderWidth: 1, borderColor: 'rgba(255,255,255,0.16)', backgroundColor: 'rgba(255,255,255,0.07)' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <Text style={[s.kicker, { color: colors.soft, flex: 1 }]}>{title.toUpperCase()}</Text>
        <Pressable onPress={onClose} hitSlop={8} accessibilityRole="button">
          <Text style={{ color: colors.muted, fontSize: 14 }}>Close</Text>
        </Pressable>
      </View>
      <Text style={{ fontSize: 14, lineHeight: 20, color: colors.soft }}>{note}</Text>
      {qr ? (
        <View style={{ alignSelf: 'center', padding: 10, borderRadius: 16, backgroundColor: '#FFFFFF' }}>
          <Qr value={value} />
        </View>
      ) : (
        <Text style={{ fontFamily: fonts.mono, fontSize: value.length < 16 ? 26 : 13, letterSpacing: value.length < 16 ? 3 : 0, color: colors.ink, textAlign: 'center' }} selectable>
          {value}
        </Text>
      )}
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Copy" kind="secondary" small style={{ flex: 1, minHeight: 44 }} onPress={() => void Clipboard.setStringAsync(value).then(() => Alert.alert('Copied'))} />
        <Button title="Share" small style={{ flex: 1, minHeight: 44 }} onPress={() => void Share.share({ message: value })} />
      </View>
      <Text style={[s.muted, { textAlign: 'center' }]}>
        One use · expires in {left < 60 ? `${left} min` : `${Math.round(left / 60)} h`}
      </Text>
    </View>
  )
}

function Connections() {
  const { client, stream, pairing, connected } = useReady()
  const insets = useSafeAreaInsets()
  const drawer = useDrawer()

  const accounts = useQuery(async () => (await client.cmd('account.list', {})).items, ['account'])
  const devices = useQuery(async () => (await client.cmd('device.list', {})).items, ['device'])
  const contacts = useQuery(
    async (): Promise<Contact[] | 'off'> => {
      try {
        return (await client.cmd('contact.list', {})).items
      } catch (e) {
        if (errCode(e) === 'unavailable') return 'off'
        throw e
      }
    },
    ['peer'],
  )

  const [login, setLogin] = useState<LoginSession | null>(null)
  const [starting, setStarting] = useState<AccountTool | null>(null)
  const [pairLink, setPairLink] = useState<{ uri: string; expiresAt: string } | null>(null)
  const [invite, setInvite] = useState<Invite | null>(null)
  const [joinText, setJoinText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(
    () =>
      stream.on(['account'], (b) => {
        if (b.type === 'account.login') setLogin((cur) => (cur && cur.id === b.login.id ? b.login : cur))
      }),
    [stream],
  )

  const run = async (key: string, what: string, fn: () => Promise<void>) => {
    setBusy(key)
    try {
      await fn()
    } catch (e) {
      Alert.alert(what, e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const startLogin = async (tool: AccountTool) => {
    setStarting(tool)
    try {
      setLogin(await client.cmd('account.login.start', { tool }))
    } catch (e) {
      Alert.alert('Login not started', e instanceof Error ? e.message : String(e))
    } finally {
      setStarting(null)
    }
  }
  const closeLogin = async () => {
    const cur = login
    setLogin(null)
    if (cur && (cur.state === 'starting' || cur.state === 'waiting')) await client.cmd('account.login.cancel', { loginId: cur.id }).catch(() => {})
    void accounts.reload()
  }

  const revokeDevice = (d: Device) =>
    Alert.alert(`Revoke ${d.name}?`, d.id === pairing.deviceId ? 'This is this phone: it will be unpaired.' : 'Its keys stop working at once.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Revoke', style: 'destructive', onPress: () => void run(`rev:${d.id}`, 'Not revoked', async () => void (await client.cmd('device.revoke', { deviceId: d.id }), devices.reload())) },
    ])
  const revokeContact = (c: Contact) =>
    Alert.alert(`Remove ${c.name}?`, 'Nothing from their agents is accepted any more, and they are told.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => void run(`ctc:${c.id}`, 'Not removed', async () => void (await client.cmd('contact.revoke', { contactId: c.id }), contacts.reload())) },
    ])

  const account = (a: AccountInfo) => {
    const color = !a.installed ? colors.faint : a.loggedIn ? colors.ok : colors.fail
    const line = !a.installed ? 'Not installed on the server' : a.loggedIn ? `${a.who ?? 'Logged in'}${a.expiresAt ? ` · until ${new Date(a.expiresAt).toLocaleDateString()}` : ''}` : 'Not logged in'
    return (
      <View key={a.tool} style={rowStyle}>
        <Tile color={color} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={s.title}>{NAME[a.tool]}</Text>
          <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
            {line}
          </Text>
          <Text style={[s.muted, { fontSize: 12, color: colors.faint }]} numberOfLines={1}>
            {WHAT[a.tool]}
          </Text>
        </View>
        {a.installed ? <Button title={a.loggedIn ? 'Again' : 'Log in'} kind={a.loggedIn ? 'secondary' : 'primary'} small busy={starting === a.tool} onPress={() => void startLogin(a.tool)} /> : null}
      </View>
    )
  }

  const device = (d: Device) => {
    const me = d.id === pairing.deviceId
    return (
      <View key={d.id} style={rowStyle}>
        <Tile color={me ? colors.ok : d.lastSeenAt && Date.now() - Date.parse(d.lastSeenAt) < 10 * 60_000 ? colors.ok : colors.faint} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={s.title} numberOfLines={1}>
            {d.name}
            {me ? <Text style={{ color: colors.muted, fontWeight: '400' }}> · this phone</Text> : null}
          </Text>
          <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
            {d.platform} · paired {ago(d.pairedAt)} ago{d.lastSeenAt ? ` · seen ${ago(d.lastSeenAt)} ago` : ''} · push {d.pushRegistered ? 'on' : 'off'}
          </Text>
        </View>
        <Button title="Revoke" kind="danger" small busy={busy === `rev:${d.id}`} onPress={() => revokeDevice(d)} />
      </View>
    )
  }

  const contact = (c: Contact) => (
    <View key={c.id} style={rowStyle}>
      <Tile color={c.revokedAt ? colors.faint : colors.ok} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text style={s.title} numberOfLines={1}>
          {c.name}
        </Text>
        <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
          added {ago(c.addedAt)} ago{c.lastMessageAt ? ` · last message ${ago(c.lastMessageAt)} ago` : ''}
        </Text>
      </View>
      <Button title="Remove" kind="danger" small busy={busy === `ctc:${c.id}`} onPress={() => revokeContact(c)} />
    </View>
  )

  const reloadAll = () => {
    void accounts.reload()
    void devices.reload()
    void contacts.reload()
  }
  const people = contacts.data
  return (
    <KeyboardAvoidingView style={[s.screen, { paddingTop: insets.top }]} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ flexDirection: 'row', paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 }}>
        <IconButton label="Open menu" onPress={drawer.open}>
          <MenuIcon size={20} />
        </IconButton>
      </View>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 40 }}
        refreshControl={<RefreshControl refreshing={accounts.loading && !!accounts.data} onRefresh={reloadAll} tintColor={colors.ink} />}
      >
        <Text accessibilityRole="header" style={s.display}>
          Connections
        </Text>
        <Text style={[s.muted, { paddingTop: 2 }]}>Everything this server is linked to, and where to add more.</Text>

        <Machine />

        <Kicker text="Logins on the server" style={{ paddingTop: 18 }} />
        {login ? <LoginCard login={login} onClose={() => void closeLogin()} /> : null}
        <ErrorLine text={accounts.error} />
        {accounts.data?.map(account)}
        {!accounts.data && !accounts.error ? <Text style={[s.muted, { marginTop: 8 }]}>Checking…</Text> : null}

        <Kicker text="Devices" style={{ paddingTop: 22 }} />
        <ErrorLine text={devices.error} />
        {devices.data?.map(device)}
        {pairLink ? (
          <Handoff
            title="Pair a device"
            value={pairLink.uri}
            expiresAt={pairLink.expiresAt}
            qr
            note="Scan this with the other phone's Principia app, or paste the link in the web app's pairing screen."
            onClose={() => setPairLink(null)}
          />
        ) : (
          <Button
            title="Pair a new device"
            kind="secondary"
            style={{ marginTop: 12 }}
            busy={busy === 'pair'}
            onPress={() =>
              void run('pair', 'Pairing not started', async () => {
                const r = await client.cmd('device.pair.start', {})
                setPairLink({ uri: r.uri, expiresAt: r.qr.expiresAt })
              })
            }
          />
        )}

        <Kicker text="Coworkers" style={{ paddingTop: 22 }} />
        <ErrorLine text={contacts.error} />
        {people === 'off' ? (
          <Text style={[s.muted, { marginTop: 6 }]}>Coworkers are not set up on this server.</Text>
        ) : (
          <>
            {people?.length === 0 ? <Text style={[s.muted, { marginTop: 6 }]}>No coworkers yet. Invite one: their agents can then ask yours for help, with your approval.</Text> : null}
            {people?.map(contact)}
            {invite ? (
              <Handoff
                title={invite.kind === 'link' ? 'Invite link' : 'Invite code'}
                value={invite.value}
                expiresAt={invite.expiresAt}
                note="Send this to your coworker. They join from their Principia: Connections → Join a coworker."
                onClose={() => setInvite(null)}
              />
            ) : (
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
                <Button
                  title="Invite link"
                  kind="secondary"
                  small
                  style={{ flex: 1, minHeight: 44 }}
                  busy={busy === 'inv:link'}
                  onPress={() => void run('inv:link', 'Invite not made', async () => setInvite(await client.cmd('invite.create', { kind: 'link' })))}
                />
                <Button
                  title="Short code"
                  kind="secondary"
                  small
                  style={{ flex: 1, minHeight: 44 }}
                  busy={busy === 'inv:code'}
                  onPress={() => void run('inv:code', 'Invite not made', async () => setInvite(await client.cmd('invite.create', { kind: 'code' })))}
                />
              </View>
            )}
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
              <TextInput
                value={joinText}
                onChangeText={setJoinText}
                placeholder="Join a coworker: paste their link or code"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel="Coworker's invite link or code"
                style={[s.input, { flex: 1, fontSize: 14 }]}
              />
              <Button
                title="Join"
                small
                style={{ minHeight: 44 }}
                disabled={joinText.trim().length < 4}
                busy={busy === 'join'}
                onPress={() =>
                  void run('join', 'Not joined', async () => {
                    const c = await client.cmd('invite.accept', { invite: joinText.trim() })
                    setJoinText('')
                    void contacts.reload()
                    Alert.alert('Connected', `${c.name} is now a coworker.`)
                  })
                }
              />
            </View>
          </>
        )}

        <Kicker text="This server" style={{ paddingTop: 22 }} />
        <Line label="Name" value={pairing.serverName} />
        <Line label="This phone reaches it" value={`${connected ? 'Online' : 'Offline'} · ${client.transport.kind === 'relay' ? 'through the relay, end-to-end encrypted' : 'over Tailscale'}`} />
        <Line label="Relay" value={pairing.relayUrl ?? 'none'} mono />
        <Line label="Tailscale" value={pairing.tailnetUrl ?? 'none'} mono />
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

export default paired(Connections)

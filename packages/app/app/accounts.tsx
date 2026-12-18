/**
 * The logins agents use on the server (Claude Code, Codex, GitHub, vibiz). Log in from the phone: the server runs the
 * CLI's own login and shows its link and code here; Claude asks for the code its page shows, pasted back in.
 */
import type { AccountInfo, AccountTool, LoginSession } from '@principia/protocol'
import * as Clipboard from 'expo-clipboard'
import { useEffect, useState } from 'react'
import { Alert, KeyboardAvoidingView, Linking, Platform, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon } from '../src/ui/icons.tsx'
import { Button, ErrorLine, IconButton, Kicker, s, Tile } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { colors, fonts } from '../src/ui/theme.ts'

const NAME: Record<AccountTool, string> = { claude: 'Claude Code', codex: 'Codex', gh: 'GitHub', vibiz: 'vibiz' }
const WHAT: Record<AccountTool, string> = {
  claude: 'Runs your Claude agents',
  codex: 'Runs Codex agents',
  gh: 'Pull requests, and git push over HTTPS',
  vibiz: 'Deploys, databases and the rest of thelastapi',
}

function Login({ login, onClose }: { login: LoginSession; onClose: () => void }) {
  const { client } = useReady()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const live = login.state === 'starting' || login.state === 'waiting'
  const send = async () => {
    setBusy(true)
    try {
      await client.cmd('account.login.input', { loginId: login.id, text: code })
      setCode('')
    } catch (e) {
      Alert.alert('Code not sent', e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <View style={{ marginTop: 14, padding: 16, gap: 12, borderRadius: 22, borderWidth: 1, borderColor: 'rgba(255,255,255,0.16)', backgroundColor: 'rgba(255,255,255,0.07)' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Tile color={login.state === 'done' ? colors.ok : login.state === 'failed' ? colors.fail : colors.ink} running={live} />
        <Text style={[s.kicker, { color: colors.soft, flex: 1 }]}>{`${NAME[login.tool]} login`.toUpperCase()}</Text>
        <Pressable onPress={onClose} hitSlop={8} accessibilityRole="button">
          <Text style={{ color: colors.muted, fontSize: 14 }}>{live ? 'Cancel' : 'Close'}</Text>
        </Pressable>
      </View>
      {login.state === 'done' ? (
        <Text style={{ fontSize: 16, color: colors.ink }}>Logged in. Agents use it from now on.</Text>
      ) : login.state === 'failed' || login.state === 'canceled' ? (
        <Text style={{ fontSize: 15, color: colors.fail }}>{login.state === 'canceled' ? 'Canceled.' : 'The login did not finish.'}</Text>
      ) : !login.url ? (
        <Text style={{ fontSize: 15, color: colors.soft }}>Starting the login on the server…</Text>
      ) : (
        <>
          <Text style={{ fontSize: 15, lineHeight: 22, color: colors.soft }}>
            {login.code ? '1. Copy the code. 2. Open the link and paste it there. This screen updates when it is done.' : login.needsCode ? '1. Open the link and sign in. 2. Copy the code the page shows and paste it below.' : 'Open the link and approve. This screen updates when it is done.'}
          </Text>
          {login.code ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Copy code ${login.code}`}
              onPress={() => void Clipboard.setStringAsync(login.code!).then(() => Alert.alert('Copied', login.code!))}
              style={{ alignItems: 'center', paddingVertical: 14, borderRadius: 16, backgroundColor: colors.bg, borderWidth: 1, borderColor: colors.line }}
            >
              <Text style={{ fontFamily: fonts.mono, fontSize: 26, letterSpacing: 3, color: colors.ink }}>{login.code}</Text>
              <Text style={[s.muted, { marginTop: 4 }]}>Tap to copy</Text>
            </Pressable>
          ) : null}
          <Button title="Open the link" onPress={() => void Linking.openURL(login.url!)} />
          {login.needsCode ? (
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput
                value={code}
                onChangeText={setCode}
                placeholder="Paste the code"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel="Code from the login page"
                style={[s.input, { flex: 1 }]}
              />
              <Button title="Send" small onPress={() => void send()} busy={busy} disabled={!code.trim()} style={{ minHeight: 44 }} />
            </View>
          ) : null}
        </>
      )}
      {login.output && login.state !== 'done' ? (
        <Text style={[s.mono, { color: colors.faint }]} numberOfLines={4}>
          {login.output.split('\n').slice(-4).join('\n')}
        </Text>
      ) : null}
    </View>
  )
}

function Accounts() {
  const { client, stream } = useReady()
  const insets = useSafeAreaInsets()
  const drawer = useDrawer()
  const q = useQuery(async () => (await client.cmd('account.list', {})).items, ['account'])
  const [login, setLogin] = useState<LoginSession | null>(null)
  const [starting, setStarting] = useState<AccountTool | null>(null)

  useEffect(
    () =>
      stream.on(['account'], (b) => {
        if (b.type === 'account.login') setLogin((cur) => (cur && cur.id === b.login.id ? b.login : cur))
      }),
    [stream],
  )

  const start = async (tool: AccountTool) => {
    setStarting(tool)
    try {
      setLogin(await client.cmd('account.login.start', { tool }))
    } catch (e) {
      Alert.alert('Login not started', e instanceof Error ? e.message : String(e))
    } finally {
      setStarting(null)
    }
  }

  const close = async () => {
    const cur = login
    setLogin(null)
    if (cur && (cur.state === 'starting' || cur.state === 'waiting')) await client.cmd('account.login.cancel', { loginId: cur.id }).catch(() => {})
    void q.reload()
  }

  const row = (a: AccountInfo) => {
    const color = !a.installed ? colors.faint : a.loggedIn ? colors.ok : colors.fail
    const line = !a.installed
      ? 'Not installed on the server'
      : a.loggedIn
        ? `${a.who ?? 'Logged in'}${a.expiresAt ? ` · until ${new Date(a.expiresAt).toLocaleDateString()}` : ''}`
        : 'Not logged in'
    return (
      <View key={a.tool} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)' }}>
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
        {a.installed ? (
          <Button title={a.loggedIn ? 'Again' : 'Log in'} kind={a.loggedIn ? 'secondary' : 'primary'} small busy={starting === a.tool} onPress={() => void start(a.tool)} />
        ) : null}
      </View>
    )
  }

  return (
    <KeyboardAvoidingView style={[s.screen, { paddingTop: insets.top }]} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ flexDirection: 'row', paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 }}>
        <IconButton label="Open menu" onPress={drawer.open}>
          <MenuIcon size={20} />
        </IconButton>
      </View>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 32 }}
        refreshControl={<RefreshControl refreshing={q.loading && !!q.data} onRefresh={() => void q.reload()} tintColor={colors.ink} />}
      >
        <Text accessibilityRole="header" style={s.display}>
          Accounts
        </Text>
        <Text style={[s.muted, { paddingTop: 2 }]}>The logins your agents use on the server.</Text>
        {login ? <Login login={login} onClose={() => void close()} /> : null}
        <ErrorLine text={q.error} />
        <Kicker text="On the server" style={{ paddingTop: 18 }} />
        {q.data?.map(row)}
        {!q.data && !q.error ? <Text style={[s.muted, { marginTop: 12 }]}>Checking…</Text> : null}
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

export default paired(Accounts)

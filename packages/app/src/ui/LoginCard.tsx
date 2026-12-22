/** A login running on the server: its link, its code (copy), and for Claude the code to paste back. */
import type { AccountTool, LoginSession } from '@principia/protocol'
import * as Clipboard from 'expo-clipboard'
import { useState } from 'react'
import { Alert, Linking, Pressable, Text, TextInput, View } from 'react-native'
import { useReady } from '../state/session.tsx'
import { Button, s, Tile } from './kit.tsx'
import { colors, fonts } from './theme.ts'

export const NAME: Record<AccountTool, string> = { claude: 'Claude Code', codex: 'Codex', gh: 'GitHub', vibiz: 'vibiz' }
export const WHAT: Record<AccountTool, string> = {
  claude: 'Runs your Claude agents',
  codex: 'Runs Codex agents',
  gh: 'Pull requests, and git push over HTTPS',
  vibiz: 'Deploys, databases and the rest of thelastapi',
}

export function LoginCard({ login, onClose }: { login: LoginSession; onClose: () => void }) {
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


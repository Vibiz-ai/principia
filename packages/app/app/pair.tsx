import { CameraView, useCameraPermissions } from 'expo-camera'
import { Redirect, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { KeyboardAvoidingView, Platform, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ArchMark } from '../src/ui/icons.tsx'
import { useSession } from '../src/state/session.tsx'
import { Button, Card, ErrorLine, s } from '../src/ui/kit.tsx'
import { colors } from '../src/ui/theme.ts'

/**
 * Scan the QR from `principia device pair` (or open its principia://pair link, which lands here with `d`), or paste
 * the link. The phone makes its keys and pairs through the relay (or over Tailscale when the code has no relay).
 */
export default function Pair() {
  const { state, pair } = useSession()
  const params = useLocalSearchParams<{ d?: string }>()
  const [perm, requestPerm] = useCameraPermissions()
  const [scanning, setScanning] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const insets = useSafeAreaInsets()

  const submit = useCallback(
    async (link: string) => {
      if (inFlight.current) return
      inFlight.current = true
      setBusy(true)
      setError(null)
      setScanning(false)
      try {
        await pair(link)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        inFlight.current = false
        setBusy(false)
      }
    },
    [pair],
  )

  useEffect(() => {
    if (params.d && state.status === 'unpaired') void submit(`principia://pair?d=${params.d}`)
  }, [params.d, state.status, submit])

  if (state.status === 'ready') return <Redirect href="/" />

  return (
    <KeyboardAvoidingView style={[s.screen, { paddingTop: insets.top }]} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={{ paddingBottom: 32 }} keyboardShouldPersistTaps="handled">
        <View style={{ alignItems: 'center', gap: 14, paddingTop: 48, paddingBottom: 12, paddingHorizontal: 24 }}>
          <ArchMark size={64} />
          <Text accessibilityRole="header" style={s.display}>
            Principia
          </Text>
          <Text style={[s.body, { textAlign: 'center', color: colors.soft }]}>
            Pair with your VM: scan the code in Connections → Pair a new device on your Mac, or run{' '}
            <Text style={s.mono}>principia device pair start</Text> on the VM.
          </Text>
        </View>
        {scanning && perm?.granted ? (
          <View style={{ margin: 16, height: 320, borderRadius: 22, overflow: 'hidden', backgroundColor: '#000' }}>
            <CameraView
              style={{ flex: 1 }}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onBarcodeScanned={busy ? undefined : (r) => void submit(r.data)}
            />
          </View>
        ) : null}
        <View style={{ marginHorizontal: 16, marginTop: 12 }}>
          {!scanning ? (
            <Button
              title="Scan the pairing code"
              busy={busy}
              onPress={async () => {
                const p = perm?.granted ? perm : await requestPerm()
                if (p.granted) setScanning(true)
                else setError('Camera access is off. Paste the pairing link instead.')
              }}
            />
          ) : (
            <Button title="Stop scanning" kind="secondary" onPress={() => setScanning(false)} />
          )}
        </View>
        <Card>
          <Text style={s.muted}>Or paste the pairing link</Text>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder="principia://pair?d=…"
            placeholderTextColor={colors.faint}
            autoCapitalize="none"
            autoCorrect={false}
            style={[s.input, { marginTop: 10 }]}
          />
          <Button title="Pair" onPress={() => void submit(text)} busy={busy} disabled={!text.trim()} style={{ marginTop: 10 }} />
        </Card>
        <ErrorLine text={error} />
        <Text style={[s.muted, { textAlign: 'center', marginHorizontal: 24, marginTop: 18 }]}>No VM yet? Open Principia on a computer and choose “Get a VM”.</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

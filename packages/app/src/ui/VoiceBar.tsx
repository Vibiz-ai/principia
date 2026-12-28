/** Takes the message box's place while recording, writing it down, or after a failure. */
import { ActivityIndicator, Pressable, Text, View } from 'react-native'
import type { VoiceApi } from '../state/useVoice.ts'
import { CheckIcon, XIcon } from './icons.tsx'
import { IconButton, Tile } from './kit.tsx'
import { colors } from './theme.ts'

/** moves with the voice, so it is plain that the microphone hears it */
function Level({ level }: { level: number }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, height: 24 }} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      {[0.55, 0.85, 1, 0.75, 0.45].map((k, i) => (
        <View key={i} style={{ width: 3, height: 4 + 20 * level * k, backgroundColor: colors.soft }} />
      ))}
    </View>
  )
}

export function VoiceBar({ voice }: { voice: VoiceApi }) {
  const time = `${Math.floor(voice.seconds / 60)}:${String(voice.seconds % 60).padStart(2, '0')}`
  return (
    <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40, marginLeft: -10 }}>
      <IconButton label="Discard the recording" size={40} onPress={voice.cancel}>
        <XIcon size={18} />
      </IconButton>
      <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 9 }} accessibilityLiveRegion="polite">
        {voice.state === 'recording' ? <Tile color={colors.fail} running /> : voice.state === 'working' ? <ActivityIndicator size="small" color={colors.soft} /> : null}
        <Text style={{ flex: 1, fontSize: voice.state === 'failed' ? 14 : 16, color: voice.state === 'failed' ? colors.fail : colors.ink, fontVariant: ['tabular-nums'] }} numberOfLines={3}>
          {voice.state === 'recording' ? `Recording ${time}` : voice.state === 'starting' ? 'Waiting for the microphone…' : voice.state === 'working' ? 'Writing it down…' : voice.error}
        </Text>
        {voice.state === 'recording' ? <Level level={voice.level} /> : null}
      </View>
      {voice.state === 'recording' ? (
        <IconButton label="Stop and turn into text" filled size={40} onPress={voice.finish}>
          <CheckIcon size={18} color={colors.bg} width={2.4} />
        </IconButton>
      ) : voice.state === 'failed' ? (
        <Pressable accessibilityRole="button" onPress={voice.retry} hitSlop={6} style={{ paddingHorizontal: 12, paddingVertical: 10 }}>
          <Text style={{ fontSize: 14, fontWeight: '600', color: colors.ink }}>Try again</Text>
        </Pressable>
      ) : null}
    </View>
  )
}

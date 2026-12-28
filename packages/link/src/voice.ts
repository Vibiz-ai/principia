/** Sends a recording to the server in parts that fit a relay frame, and answers with its text. */
import { isRetryable, PrincipiaError, VOICE_MAX_PARTS, VOICE_PART_CHARS, type ArgsIn } from '@principia/protocol'

export type VoiceMime = ArgsIn<'voice.transcribe'>['mime']

/** The file's type as the server names it, from a recorder's own ("audio/webm;codecs=opus"). */
export function voiceMime(type: string): VoiceMime {
  if (type.includes('webm')) return 'audio/webm'
  if (type.includes('ogg')) return 'audio/ogg'
  if (type.includes('wav')) return 'audio/wav'
  return 'audio/mp4'
}

export async function sendVoice(
  call: (args: ArgsIn<'voice.transcribe'>) => Promise<{ text: string | null }>,
  rec: { base64: string; mime: VoiceMime },
  o: { attempts?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<string> {
  const parts = Math.ceil(rec.base64.length / VOICE_PART_CHARS)
  if (parts === 0) return ''
  if (parts > VOICE_MAX_PARTS) throw new PrincipiaError('too_large', 'The recording is too long. Send it in shorter pieces.')
  const uploadId = `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12).padEnd(10, '0')}`
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let text: string | null = null
  for (let part = 0; part < parts; part++) {
    const audio = rec.base64.slice(part * VOICE_PART_CHARS, (part + 1) * VOICE_PART_CHARS)
    for (let attempt = 1; ; attempt++) {
      try {
        text = (await call({ uploadId, part, parts, mime: rec.mime, audio })).text
        break
      } catch (e) {
        // the same upload id: the server joins the work it already started
        if (attempt >= (o.attempts ?? 4) || !isRetryable(PrincipiaError.from(e).code)) throw e
        await sleep(500 * 2 ** attempt)
      }
    }
  }
  if (text === null) throw new PrincipiaError('internal', 'The server did not get the whole recording.')
  return text
}

/**
 * Below this peak (dBFS) in a whole recording the microphone heard nothing: muted, or taken by another app. Such a
 * recording is never sent: given pure silence, a transcriber makes words up.
 */
export const VOICE_SILENCE_DB = -55
export const VOICE_NOTHING_HEARD = 'The microphone heard nothing. Is it muted or used by another app?'

/** A level in dBFS as 0..1 for the meter. */
export function voiceLevel(db: number): number {
  return Math.min(1, Math.max(0, (db + 55) / 45))
}

/**
 * Talk instead of typing: record, stop, and the server writes it down. A recording that could not be turned into text
 * is kept, to try again.
 */
import { sendVoice, VOICE_NOTHING_HEARD, VOICE_SILENCE_DB, voiceLevel } from '@principia/link/voice'
import { AudioQuality, IOSOutputFormat, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioRecorder, type RecordingOptions } from 'expo-audio'
import { File } from 'expo-file-system'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useReady } from './session.tsx'

const MAX_S = 15 * 60

/** speech in one channel: small enough for the relay, clear enough to transcribe */
const OPTIONS: RecordingOptions = {
  extension: '.m4a',
  sampleRate: 24_000,
  numberOfChannels: 1,
  bitRate: 48_000,
  isMeteringEnabled: true,
  android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
  ios: { outputFormat: IOSOutputFormat.MPEG4AAC, audioQuality: AudioQuality.MAX, linearPCMBitDepth: 16, linearPCMIsBigEndian: false, linearPCMIsFloat: false },
  web: {},
}

export interface VoiceApi {
  state: 'idle' | 'starting' | 'recording' | 'working' | 'failed'
  seconds: number
  /** how loud the microphone hears it now, 0..1 */
  level: number
  error: string | null
  start(): void
  /** stop and turn it into text */
  finish(): void
  retry(): void
  cancel(): void
}

export function useVoice(onText: (text: string) => void): VoiceApi {
  const { client } = useReady()
  const recorder = useAudioRecorder(OPTIONS)
  const [state, setState] = useState<VoiceApi['state']>('idle')
  const [seconds, setSeconds] = useState(0)
  const [level, setLevel] = useState(0)
  /** the loudest moment, dBFS; null while the recorder gave no level */
  const peak = useRef<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const uri = useRef<string | null>(null)
  /** each recording's own number: a canceled one's late answer is dropped */
  const run = useRef(0)
  const recording = useRef(false)
  const onTextRef = useRef(onText)
  onTextRef.current = onText

  const forget = () => {
    if (uri.current) {
      try {
        new File(uri.current).delete()
      } catch {
        // already gone: it is in the cache folder anyway
      }
    }
    uri.current = null
  }
  /** starting, stopping and canceling touch the same recorder: one after the other */
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const inTurn = <T,>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.current.then(fn, fn)
    queue.current = p.catch(() => undefined)
    return p
  }
  const stop = useCallback(async () => {
    if (!recording.current) return
    recording.current = false
    await recorder.stop()
    uri.current = recorder.uri
    // hand the speaker back to whatever was playing
    await setAudioModeAsync({ allowsRecording: false }).catch(() => undefined)
  }, [recorder])

  const fail = (e: unknown) => {
    setError(e instanceof Error ? e.message : String(e))
    setState('failed')
  }

  const transcribe = async (mine = run.current) => {
    setState('working')
    setError(null)
    try {
      if (!uri.current) throw new Error('Nothing was recorded.')
      const base64 = await new File(uri.current).base64()
      // sendVoice retries by itself
      const text = await sendVoice((args) => client.cmd('voice.transcribe', args), { base64, mime: 'audio/mp4' }, { attempts: 1 })
      if (mine !== run.current) return
      forget()
      if (text) {
        onTextRef.current(text)
        setState('idle')
      } else fail(new Error('No clear speech in that recording.'))
    } catch (e) {
      if (mine === run.current) fail(e)
    }
  }

  const start = async () => {
    const mine = ++run.current
    setError(null)
    setSeconds(0)
    setLevel(0)
    peak.current = null
    setState('starting')
    try {
      await inTurn(async () => {
        if (mine !== run.current) return
        forget()
        const perm = await requestRecordingPermissionsAsync()
        if (!perm.granted) throw new Error('Principia may not use the microphone. Allow it in Settings → Principia.')
        try {
          await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true })
          await recorder.prepareToRecordAsync()
          if (mine !== run.current) return
          recorder.record()
          recording.current = true
          setState('recording')
        } finally {
          // canceled or failed on the way: hand the speaker back
          if (!recording.current) await setAudioModeAsync({ allowsRecording: false }).catch(() => undefined)
        }
      })
    } catch (e) {
      if (mine === run.current) fail(e)
    }
  }
  const finish = async () => {
    if (!recording.current) return
    const mine = run.current
    setState('working')
    try {
      await inTurn(stop)
    } catch (e) {
      if (mine === run.current) fail(e)
      return
    }
    // discarded meanwhile: cancel() removes the file
    if (mine !== run.current) return
    if (peak.current !== null && peak.current < VOICE_SILENCE_DB) {
      forget()
      return fail(new Error(VOICE_NOTHING_HEARD))
    }
    await transcribe(mine)
  }
  const cancel = async () => {
    run.current++
    setState('idle')
    setError(null)
    await inTurn(async () => {
      await stop().catch(() => undefined)
      forget()
    })
  }

  const finishRef = useRef(finish)
  finishRef.current = finish
  useEffect(() => {
    if (state !== 'recording') return
    const t0 = Date.now()
    const t = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000)
      setSeconds(s)
      const db = recorder.getStatus().metering
      if (db !== undefined) {
        peak.current = Math.max(peak.current ?? -160, db)
        setLevel(voiceLevel(db))
      }
      if (s >= MAX_S) void finishRef.current()
    }, 120)
    return () => clearInterval(t)
  }, [state, recorder])
  useEffect(
    () => () => {
      run.current++
      // the recorder itself is released by its hook
      if (recording.current) void setAudioModeAsync({ allowsRecording: false }).catch(() => undefined)
    },
    [],
  )
  return { state, seconds, level, error, start: () => void start(), finish: () => void finish(), retry: () => void (uri.current ? transcribe() : start()), cancel: () => void cancel() }
}

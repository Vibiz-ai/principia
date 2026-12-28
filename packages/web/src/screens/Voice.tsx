/**
 * Talk instead of typing: record, stop, and the text lands in the message box to read before it is sent. A recording
 * that could not be turned into text is kept, to try again.
 */
import { sendVoice, VOICE_NOTHING_HEARD, VOICE_SILENCE_DB, voiceLevel, voiceMime, type VoiceMime } from '@principia/link/voice'
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText, useClient } from '../lib/hooks.tsx'
import { CheckIcon, IconButton, MicIcon, XIcon } from './kit.tsx'

const MAX_S = 15 * 60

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

/** The microphone's level in dBFS, read on demand; null where the browser cannot tell. */
function meter(stream: MediaStream): { db(): number; close(): void } | null {
  if (typeof AudioContext === 'undefined') return null
  const ctx = new AudioContext()
  const an = ctx.createAnalyser()
  an.fftSize = 2048
  ctx.createMediaStreamSource(stream).connect(an)
  const buf = new Float32Array(an.fftSize)
  return {
    db() {
      // not running yet: it would read as silence
      if (ctx.state !== 'running') return 0
      an.getFloatTimeDomainData(buf)
      let max = 0
      for (const v of buf) max = Math.max(max, Math.abs(v))
      return max > 0 ? 20 * Math.log10(max) : -160
    },
    close: () => void ctx.close().catch(() => undefined),
  }
}

async function toBase64(blob: Blob): Promise<string> {
  const url = await new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(new Error('The recording could not be read.'))
    r.readAsDataURL(blob)
  })
  return url.slice(url.indexOf(',') + 1)
}

export function useVoice(onText: (text: string) => void): VoiceApi {
  const client = useClient()
  const [state, setState] = useState<VoiceApi['state']>('idle')
  const [seconds, setSeconds] = useState(0)
  const [level, setLevel] = useState(0)
  const ear = useRef<ReturnType<typeof meter>>(null)
  /** the loudest moment, dBFS; null when it cannot be measured */
  const peak = useRef<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const rec = useRef<MediaRecorder | null>(null)
  const saved = useRef<{ base64: string; mime: VoiceMime } | null>(null)
  /** each recording's own number: a canceled one's late answer is dropped */
  const run = useRef(0)
  const onTextRef = useRef(onText)
  onTextRef.current = onText

  const release = () => {
    ear.current?.close()
    ear.current = null
    const r = rec.current
    rec.current = null
    if (r && r.state !== 'inactive') r.stop()
    r?.stream.getTracks().forEach((t) => t.stop())
  }
  const fail = (e: unknown) => {
    setError(errorText(e))
    setState('failed')
  }

  const transcribe = useCallback(async (mine = run.current) => {
    if (!saved.current || mine !== run.current) return
    setState('working')
    setError(null)
    try {
      const text = await sendVoice(async (args) => {
        const r = await client.cmd('voice.transcribe', args)
        if (r.status !== 'ok') throw new Error('The voice note waits for approval.')
        return r.result
      }, saved.current)
      if (mine !== run.current) return
      saved.current = null
      if (text) {
        onTextRef.current(text)
        setState('idle')
      } else fail(new Error('No clear speech in that recording.'))
    } catch (e) {
      if (mine === run.current) fail(e)
    }
  }, [client])

  const start = async () => {
    const mine = ++run.current
    saved.current = null
    setError(null)
    setSeconds(0)
    setLevel(0)
    peak.current = null
    setState('starting')
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('This browser cannot record audio.')
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      if (mine !== run.current) return stream.getTracks().forEach((t) => t.stop())
      const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported(t))
      const r = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 48_000 })
      const chunks: Blob[] = []
      r.ondataavailable = (e) => e.data.size && chunks.push(e.data)
      r.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        if (mine !== run.current) return
        if (peak.current !== null && peak.current < VOICE_SILENCE_DB) return fail(new Error(VOICE_NOTHING_HEARD))
        try {
          const base64 = await toBase64(new Blob(chunks, { type: r.mimeType }))
          if (mine !== run.current) return
          saved.current = { base64, mime: voiceMime(r.mimeType) }
          await transcribe(mine)
        } catch (e) {
          if (mine === run.current) fail(e)
        }
      }
      rec.current = r
      ear.current = meter(stream)
      r.start(1000)
      setState('recording')
    } catch (e) {
      if (mine !== run.current) return
      fail((e as { name?: string }).name === 'NotAllowedError' ? new Error('Principia may not use the microphone. Allow it in the browser or system settings.') : e)
    }
  }
  const finish = () => {
    if (rec.current?.state === 'recording') {
      setState('working')
      rec.current.stop()
      release()
    }
  }
  const cancel = () => {
    run.current++
    release()
    saved.current = null
    setError(null)
    setState('idle')
  }

  const finishRef = useRef(finish)
  finishRef.current = finish
  useEffect(() => {
    if (state !== 'recording') return
    const t0 = Date.now()
    const t = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000)
      setSeconds(s)
      if (ear.current) {
        const db = ear.current.db()
        peak.current = Math.max(peak.current ?? -160, db)
        setLevel(voiceLevel(db))
      }
      if (s >= MAX_S) finishRef.current()
    }, 100)
    return () => clearInterval(t)
  }, [state])
  useEffect(
    () => () => {
      run.current++
      release()
    },
    [],
  )
  return { state, seconds, level, error, start: () => void start(), finish, retry: () => void (saved.current ? transcribe() : start()), cancel }
}

export function MicButton({ voice }: { voice: VoiceApi }) {
  return (
    <IconButton label="Record a voice message" size={40} type="button" onClick={voice.start}>
      <MicIcon size={18} />
    </IconButton>
  )
}

/** Takes the message box's place while recording, writing it down, or after a failure. */
export function VoiceBar({ voice }: { voice: VoiceApi }) {
  const time = `${Math.floor(voice.seconds / 60)}:${String(voice.seconds % 60).padStart(2, '0')}`
  return (
    <div className="voice-bar">
      <IconButton label="Discard the recording" size={40} type="button" onClick={voice.cancel}>
        <XIcon size={18} />
      </IconButton>
      <span className="voice-text" role="status">
        {voice.state === 'recording' ? (
          <>
            <span className="rec-dot" aria-hidden="true" /> Recording <span aria-hidden="true">{time}</span>
            <span className="level" aria-hidden="true">
              {[0.55, 0.85, 1, 0.75, 0.45].map((k, i) => (
                <span key={i} style={{ height: 4 + 18 * voice.level * k }} />
              ))}
            </span>
          </>
        ) : voice.state === 'starting' ? (
          'Waiting for the microphone…'
        ) : voice.state === 'working' ? (
          'Writing it down…'
        ) : (
          <span className="fail">{voice.error}</span>
        )}
      </span>
      {voice.state === 'recording' ? (
        <IconButton label="Stop and turn into text" filled size={40} type="button" onClick={voice.finish}>
          <CheckIcon size={18} width={2.4} />
        </IconButton>
      ) : voice.state === 'failed' ? (
        <button type="button" className="link" onClick={voice.retry}>
          Try again
        </button>
      ) : null}
    </div>
  )
}

/**
 * The app's one piece of global state: are we paired, and if so the command client and the live event stream.
 * Transport order: relay tunnel first (works anywhere), Tailscale direct as the fallback.
 */
import { reporter } from '@principia/link/reporter'
import type { PresenceProof } from '@principia/protocol'
import * as Device from 'expo-device'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AppState, Platform } from 'react-native'
import { fromB64u } from '../lib/b64u.ts'
import { PrincipiaClient } from '../lib/client.ts'
import { generateDeviceKeys } from '../lib/crypto.ts'
import { DirectTransport } from '../lib/direct.ts'
import { pairCompleteArgs, PairingError, pairingFrom, parsePairingLink, type Pairing } from '../lib/pairing.ts'
import { makePresenceProof, type Decision } from '../lib/presence.ts'
import { pushRegistrar } from '../lib/pushRegistrar.ts'
import { EventStream } from '../lib/stream.ts'
import { FailoverTransport, type FetchLike, type Transport, type WsFactory, type WsLike } from '../lib/transport.ts'
import { TunnelTransport } from '../lib/tunnel.ts'
import { registerPush, type PushStatus } from '../native/push.ts'
import { biometricsReady, loadSession, readSigningSecret, saveSession, wipeSession, type StoredSession } from '../native/secure.ts'

const ws: WsFactory = (url) => new WebSocket(url) as unknown as WsLike
const fetcher: FetchLike = (url, init) => fetch(url, init)

// a crash is noted for the next report, then goes on as before
const errors = (globalThis as { ErrorUtils?: { getGlobalHandler(): (e: unknown, fatal?: boolean) => void; setGlobalHandler(f: (e: unknown, fatal?: boolean) => void): void } }).ErrorUtils
if (errors) {
  const before = errors.getGlobalHandler()
  errors.setGlobalHandler((e, fatal) => {
    reporter.add('crash', e instanceof Error ? e.message : String(e), { detail: e instanceof Error ? e.stack : undefined })
    before(e, fatal)
  })
}

/** longer than this off screen, and the socket is taken for dead */
const AWAY_MS = 10_000

export type SessionState =
  | { status: 'loading' }
  | { status: 'unpaired' }
  | { status: 'ready'; pairing: Pairing; client: PrincipiaClient; stream: EventStream }

interface SessionApi {
  state: SessionState
  connected: boolean
  push: PushStatus | null
  /** bumps when the server says our event position is lost: screens refetch */
  resyncs: number
  pair(link: string): Promise<void>
  unpair(): Promise<void>
  /** Face ID, then a signed presence proof for one decision */
  presence(approvalId: string, decision: Decision): Promise<PresenceProof>
}

const Ctx = createContext<SessionApi | null>(null)

function transportsFor(s: StoredSession): Transport {
  const p = s.pairing
  const list: Array<() => Transport> = []
  if (p.relayUrl) {
    const relayUrl = p.relayUrl
    list.push(
      () =>
        new TunnelTransport({ relayUrl, serverId: p.serverId, deviceId: p.deviceId, boxSecret: s.boxSecret, serverBoxPublic: fromB64u(p.serverBoxPublicKey), ws }),
    )
  }
  if (p.tailnetUrl) {
    const baseUrl = p.tailnetUrl
    list.push(() => new DirectTransport({ baseUrl, token: s.token, fetch: fetcher, ws, reachMs: 5_000 }))
  }
  return new FailoverTransport(list)
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: 'loading' })
  const [connected, setConnected] = useState(false)
  const [push, setPush] = useState<PushStatus | null>(null)
  const [resyncs, setResyncs] = useState(0)
  const current = useRef<SessionState>(state)
  current.current = state

  const start = useCallback((s: StoredSession) => {
    const transport = transportsFor(s)
    const client = new PrincipiaClient({ transport })
    // on launch and right after pairing; again on a reconnect while the last try failed
    const push = pushRegistrar(() => registerPush(client), setPush)
    const onStatus = (c: boolean) => {
      setConnected(c)
      push.onConnected(c)
    }
    const stream = new EventStream({ transport, onStatus, onResync: () => setResyncs((n) => n + 1) })
    stream.start()
    reporter.attach(Platform.OS === 'android' ? 'android' : 'ios', (r) => client.cmd('client.report', r))
    setState({ status: 'ready', pairing: s.pairing, client, stream })
    push.start()
  }, [])

  useEffect(() => {
    let alive = true
    loadSession().then(
      (s) => {
        if (!alive) return
        if (s) start(s)
        else setState({ status: 'unpaired' })
      },
      () => alive && setState({ status: 'unpaired' }),
    )
    return () => {
      alive = false
      const s = current.current
      if (s.status === 'ready') {
        s.stream.stop()
        s.client.transport.close()
      }
    }
  }, [start])

  // iOS cuts the socket of an app that is away, without saying so: after a while away connect again at once, after a
  // glance elsewhere check that it still answers
  useEffect(() => {
    let leftAt: number | null = null
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'background') leftAt = Date.now()
      if (st !== 'active' || current.current.status !== 'ready') return
      const away = leftAt === null ? 0 : Date.now() - leftAt
      leftAt = null
      if (away > AWAY_MS) current.current.stream.restart()
      else current.current.stream.check(4_000)
    })
    return () => sub.remove()
  }, [])

  const pair = useCallback(
    async (link: string) => {
      const qr = parsePairingLink(link)
      if (!(await biometricsReady())) throw new PairingError('Set up Face ID or a fingerprint first: risky approvals need it.')
      const keys = generateDeviceKeys()
      // through the relay when the server reserved a device id (no Tailscale needed on the phone), else over Tailscale
      const transport =
        qr.relayUrl && qr.deviceId
          ? new TunnelTransport({
              relayUrl: qr.relayUrl,
              serverId: qr.serverId,
              deviceId: qr.deviceId,
              boxSecret: keys.box.secret,
              serverBoxPublic: fromB64u(qr.serverBoxPublicKey),
              ws,
              pairing: { secret: qr.secret, boxPublic: keys.box.publicKey },
            })
          : qr.tailnetUrl
            ? new DirectTransport({ baseUrl: qr.tailnetUrl, token: null, fetch: fetcher, ws })
            : null
      if (!transport) throw new PairingError('This code has no way to reach the VM. Show a new code on the VM.')
      const client = new PrincipiaClient({ transport })
      const platform = Platform.OS === 'android' ? 'android' : 'ios'
      let paired: { device: import('@principia/protocol').Device; token: string }
      try {
        paired = await client.cmd('device.pair.complete', pairCompleteArgs(qr, keys, Device.deviceName ?? 'Phone', platform))
      } finally {
        transport.close()
      }
      const { device, token } = paired
      const pairing = pairingFrom(qr, device)
      await saveSession(pairing, token, keys)
      start({ pairing, token, boxSecret: keys.box.secret })
    },
    [start],
  )

  const unpair = useCallback(async () => {
    const s = current.current
    if (s.status === 'ready') {
      // revoke our own device first, so the token and keys stop working even if this copy leaked
      try {
        await s.client.cmd('device.revoke', { deviceId: s.pairing.deviceId })
      } catch {}
      s.stream.stop()
      s.client.transport.close()
    }
    await wipeSession()
    setPush(null)
    setState({ status: 'unpaired' })
  }, [])

  const presence = useCallback(async (approvalId: string, decision: Decision) => {
    const s = current.current
    if (s.status !== 'ready') throw new Error('not paired')
    const signSecret = await readSigningSecret(decision === 'approve' ? 'Approve this action' : 'Deny this action')
    return makePresenceProof({ deviceId: s.pairing.deviceId, approvalId, decision, signSecret })
  }, [])

  const api = useMemo<SessionApi>(() => ({ state, connected, push, resyncs, pair, unpair, presence }), [state, connected, push, resyncs, pair, unpair, presence])
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>
}

export function useSession(): SessionApi {
  const v = useContext(Ctx)
  if (!v) throw new Error('useSession outside SessionProvider')
  return v
}

/** The paired session; screens under (tabs) only render when paired. */
export function useReady(): Extract<SessionState, { status: 'ready' }> & Omit<SessionApi, 'state'> {
  const s = useSession()
  if (s.state.status !== 'ready') throw new Error('not paired')
  return { ...s, ...s.state }
}

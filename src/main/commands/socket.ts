/**
 * CLI-FIRST.md §3.3: the local socket. Unix domain socket <userData>/run/principia.sock (dir 0700, socket 0600); when
 * that path is too long for sun_path it lives in $TMPDIR. JSON lines: one envelope per line, one result line back. No
 * TCP port. Each connection's peer pid (native/peercred) is handed to dispatch for the token's peer check.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { CallEnvelope, CallResult } from '../../shared/commands/types'
import { STREAM_APP_CLOSING } from '../../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../../shared/commands/version'
import type { PeerCred } from './peer'

export const MAX_REQUEST_BYTES = 256 * 1024
/** macOS sun_path is 104 bytes */
const SUN_PATH_MAX = 100

export function socketPathFor(userData: string, tmp = os.tmpdir()): string {
  const p = path.join(userData, 'run', 'principia.sock')
  if (Buffer.byteLength(p) <= SUN_PATH_MAX) return p
  const h = createHash('sha256').update(userData).digest('hex').slice(0, 8)
  return path.join(tmp, `principia-${h}`, 'principia.sock')
}

/** A connection's stream (watch): lines written before the call's own reply wait for it; onClose when the client goes. */
export interface ConnStream {
  write(line: unknown): void
  onClose(fn: () => void): void
  /** ends the stream from the server: one last `{ event: 'stream:closed', reason }` line, then the connection goes */
  close(reason: string): void
}

/**
 * §9: a stream's backlog. A client that stops reading (`principia watch | sleep 9999`, a suspended process) never grows
 * the main process past this: past it the stream is closed and the client told why.
 */
export const STREAM_MAX_BUFFERED = 1024 * 1024
/** lines a stream may hold before its call's own reply is out */
export const STREAM_MAX_HELD = 1000
export type Handle = (env: CallEnvelope, peerPid: number | null | undefined, stream: ConnStream) => Promise<CallResult>

export interface CommandSocket {
  path: string
  close(): Promise<void>
}

function fdOf(sock: net.Socket): number | null {
  const fd = (sock as unknown as { _handle?: { fd?: number } })._handle?.fd
  return typeof fd === 'number' && fd >= 0 ? fd : null
}

export async function startCommandSocket(o: { path: string; handle: Handle; peerCred?: PeerCred | null; log?: { warn(m: string, meta?: Record<string, unknown>): void } }): Promise<CommandSocket> {
  const dir = path.dirname(o.path)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  try {
    fs.unlinkSync(o.path)
  } catch {
    /* none left over */
  }
  // allowHalfOpen: a client that writes its request and end()s (`printf … | nc -U`) still gets its reply; the server
  // ends its side once every request read before the end has been answered (a stream's lines included)
  /** §9: connections whose call has answered and that stay open (a watch stream): told when Principia goes away */
  const live = new Set<() => void>()
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    // the peer, once per connection (undefined: the check is unavailable)
    let peerPid: number | null | undefined
    if (o.peerCred) {
      const fd = fdOf(sock)
      let peer: { pid: number; uid: number } | null
      try {
        peer = fd === null ? null : o.peerCred.peer(fd)
      } catch {
        peer = null
      }
      // §3.3: the peer's uid must be ours, always
      if (peer && typeof process.getuid === 'function' && peer.uid !== process.getuid()) {
        o.log?.warn('commands: socket peer of another user refused', { uid: peer.uid })
        sock.destroy()
        return
      }
      peerPid = peer?.pid ?? null
    }
    let buf = ''
    let chain = Promise.resolve()
    const reply = (r: unknown): void => {
      if (!sock.destroyed) sock.write(`${JSON.stringify(r)}\n`)
    }
    // §9: a streaming call (watch) writes more lines after its reply; until the reply is out they wait
    const closers: (() => void)[] = []
    let replied = false
    let ended = false
    const held: unknown[] = []
    const runClosers = (): void => {
      for (const f of closers.splice(0)) {
        try {
          f()
        } catch {
          /* closing */
        }
      }
    }
    const stream: ConnStream = {
      write: (line) => {
        if (sock.destroyed || ended) return
        if (!replied) {
          if (held.length >= STREAM_MAX_HELD) return stream.close('slow_reader')
          held.push(line)
          return
        }
        if (sock.writableLength > STREAM_MAX_BUFFERED) return stream.close('slow_reader')
        reply(line)
      },
      onClose: (fn) => void closers.push(fn),
      close: (reason) => {
        if (ended) return
        ended = true
        held.length = 0
        // the subscription ends now, whatever the client does with the last line
        runClosers()
        if (sock.destroyed) return
        sock.write(`${JSON.stringify({ at: new Date().toISOString(), event: 'stream:closed', companyId: null, payload: { reason } })}\n`)
        sock.end()
        // a reader that never drains is let go, so its backlog is freed
        const t = setTimeout(() => sock.destroy(), 5000)
        t.unref?.()
      }
    }
    // Principia quits or restarts (CommandSocket.close): an open stream ends with its closing line, so the client can
    // tell "Principia went away, reconnect" from a normal end
    const goingAway = (): void => {
      if (replied && !ended && !sock.destroyed) stream.close(STREAM_APP_CLOSING)
    }
    live.add(goingAway)
    sock.on('close', () => {
      live.delete(goingAway)
      runClosers()
    })
    sock.setEncoding('utf8')
    sock.on('data', (chunk: string) => {
      buf += chunk
      if (Buffer.byteLength(buf) > MAX_REQUEST_BYTES && !buf.includes('\n')) {
        reply({ ok: false, error: { code: 'bad_request', message: 'Request too large (256 KiB max)' }, meta: { command: '', requestId: null, caller: 'unknown', schema: COMMAND_SCHEMA_STRING } })
        sock.destroy()
        return
      }
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        chain = chain.then(async () => {
          let env: CallEnvelope
          try {
            env = JSON.parse(line) as CallEnvelope
          } catch {
            reply({ ok: false, error: { code: 'bad_request', message: 'Not JSON' }, meta: { command: '', requestId: null, caller: 'unknown', schema: COMMAND_SCHEMA_STRING } })
            return
          }
          try {
            replied = false
            reply(await o.handle(env, peerPid, stream))
            replied = true
            for (const l of held.splice(0)) reply(l)
          } catch (e) {
            reply({ ok: false, error: { code: 'internal', message: e instanceof Error ? e.message : String(e) }, meta: { command: '', requestId: null, caller: 'unknown', schema: COMMAND_SCHEMA_STRING } })
          }
        })
      }
    })
    sock.on('end', () => {
      void chain.then(() => {
        if (!sock.destroyed) sock.end()
      })
    })
    sock.on('error', () => sock.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(o.path, () => {
      server.off('error', reject)
      resolve()
    })
  })
  try {
    fs.chmodSync(o.path, 0o600)
  } catch (e) {
    o.log?.warn('commands: socket chmod failed', { e: String(e) })
  }
  return {
    path: o.path,
    close: () =>
      new Promise<void>((resolve) => {
        for (const f of [...live]) {
          try {
            f()
          } catch {
            /* closing */
          }
        }
        server.close(() => resolve())
        try {
          fs.unlinkSync(o.path)
        } catch {
          /* gone */
        }
      })
  }
}

/** A minimal client (tests, the CLI phase): one envelope -> one result. */
export function callSocket(socketPath: string, env: CallEnvelope, timeoutMs = 30_000): Promise<CallResult> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(socketPath)
    let buf = ''
    const t = setTimeout(() => {
      s.destroy()
      reject(new Error('timeout'))
    }, timeoutMs)
    s.setEncoding('utf8')
    s.on('connect', () => s.write(`${JSON.stringify(env)}\n`))
    s.on('data', (c: string) => {
      buf += c
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        clearTimeout(t)
        s.end()
        try {
          resolve(JSON.parse(buf.slice(0, nl)) as CallResult)
        } catch (e) {
          reject(e)
        }
      }
    })
    s.on('error', (e) => {
      clearTimeout(t)
      reject(e)
    })
  })
}

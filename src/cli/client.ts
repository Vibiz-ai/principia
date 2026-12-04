/**
 * The principia CLI's socket client (CLI-FIRST.md §3.3): JSON lines over the local Unix socket. One envelope out, one
 * reply back; a streaming command (watch) keeps sending lines after its reply until either side closes.
 */
import net from 'node:net'
import type { CallEnvelope, CallResult } from '../shared/commands/types'

export class Unreachable extends Error {}

/** One call. Rejects with Unreachable when nothing listens on the socket. */
export function callOnce(socketPath: string, env: CallEnvelope, timeoutMs: number): Promise<CallResult> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(socketPath)
    let buf = ''
    let done = false
    const finish = (f: () => void): void => {
      if (done) return
      done = true
      clearTimeout(t)
      s.destroy()
      f()
    }
    const t = setTimeout(() => finish(() => reject(new Unreachable(`Principia did not answer in ${Math.round(timeoutMs / 1000)}s`))), timeoutMs)
    s.setEncoding('utf8')
    s.on('connect', () => s.write(`${JSON.stringify(env)}\n`))
    s.on('data', (c: string) => {
      buf += c
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      const line = buf.slice(0, nl)
      finish(() => {
        try {
          resolve(JSON.parse(line) as CallResult)
        } catch (e) {
          reject(e)
        }
      })
    })
    s.on('error', (e) => finish(() => reject(new Unreachable(e.message))))
    s.on('close', () => finish(() => reject(new Unreachable('Principia closed the connection'))))
  })
}

/** A streaming call: the reply first (onReply), then every line (onLine) until the stream ends. */
export function callStream(socketPath: string, env: CallEnvelope, onReply: (r: CallResult) => void, onLine: (line: unknown) => void): { done: Promise<void>; close(): void } {
  let sock: net.Socket | null = null
  const done = new Promise<void>((resolve, reject) => {
    const s = net.createConnection(socketPath)
    sock = s
    let buf = ''
    let first = true
    s.setEncoding('utf8')
    s.on('connect', () => s.write(`${JSON.stringify(env)}\n`))
    s.on('data', (c: string) => {
      buf += c
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line.trim()) continue
        let v: unknown
        try {
          v = JSON.parse(line)
        } catch {
          continue
        }
        if (first) {
          first = false
          onReply(v as CallResult)
          if (!(v as CallResult).ok) s.end()
        } else onLine(v)
      }
    })
    s.on('error', (e) => (first ? reject(new Unreachable(e.message)) : resolve()))
    s.on('close', () => resolve())
  })
  return { done, close: () => sock?.end() }
}

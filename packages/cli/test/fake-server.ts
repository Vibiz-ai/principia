/** A fake principiad for tests: records every request and answers with a scripted handler. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

export interface Seen {
  method: string
  path: string
  headers: IncomingMessage['headers']
  body: any
}

export type Handler = (req: Seen) => { status?: number; body: unknown; delayMs?: number } | 'hang'

export interface Fake {
  url: string
  socketPath: string
  seen: Seen[]
  handle: Handler
  close: () => Promise<void>
}

export const meta = (cmd: string) => ({ cmd, requestId: 'req_TEST', protocol: '2.0', replayed: false, durationMs: 1 })

export async function startFake(): Promise<Fake> {
  const dir = mkdtempSync(join(tmpdir(), 'pcli-'))
  const socketPath = join(dir, 'principiad-v2.sock')
  const fake = { seen: [] as Seen[], handle: ((r: Seen) => ({ body: { status: 'ok', result: { ok: true }, meta: meta(r.body?.cmd ?? '') } })) as Handler }
  const onReq = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const seen: Seen = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: text ? JSON.parse(text) : null }
      fake.seen.push(seen)
      const out = fake.handle(seen)
      if (out === 'hang') return
      const send = (): void => {
        res.writeHead(out.status ?? 200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out.body))
      }
      if (out.delayMs) setTimeout(send, out.delayMs)
      else send()
    })
  }
  const servers: Server[] = [createServer(onReq), createServer(onReq)]
  await new Promise<void>((r) => servers[0]!.listen(socketPath, r))
  await new Promise<void>((r) => servers[1]!.listen(0, '127.0.0.1', r))
  const port = (servers[1]!.address() as AddressInfo).port
  return Object.assign(fake, {
    url: `http://127.0.0.1:${port}`,
    socketPath,
    close: async () => {
      for (const s of servers) {
        s.closeAllConnections()
        await new Promise<void>((r) => s.close(() => r()))
      }
      rmSync(dir, { recursive: true, force: true })
    },
  })
}

/** An Io that captures output. */
export function captureIo(env: Record<string, string | undefined>, stdin = '') {
  const out = { stdout: '', stderr: '' }
  return {
    out,
    io: {
      env,
      stdout: (s: string) => void (out.stdout += s),
      stderr: (s: string) => void (out.stderr += s),
      readStdin: async () => stdin,
      exists: () => false,
      sleep: async () => {},
    },
  }
}

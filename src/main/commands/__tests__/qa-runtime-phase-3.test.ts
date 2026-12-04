/**
 * QA of the runtime phase, pass 3 (CLI-FIRST.md §13.3), found by driving the built app with the real `principia` CLI
 * and `principia mcp` on a temp HIVE_USER_DATA. Each open bug is `it.fails`: it passes while the bug is there and
 * turns red once it is fixed (then make it a plain `it`).
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { callOnce, callStream } from '../../../cli/client'
import { run } from '../../../cli/run'
import { byPath } from '../../../shared/commands/registry'
import { COMMAND_SCHEMA_STRING } from '../../../shared/commands/version'
import type { CallResult } from '../../../shared/commands/types'
import { EXIT } from '../../../shared/commands/types'
import { inputSchemaOf } from '../flags'
import { startCommandSocket } from '../socket'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pqa-rt3-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const ok = (command: string): CallResult => ({ ok: true, result: { watching: true }, meta: { command, requestId: null, caller: 'founder/cli', schema: COMMAND_SCHEMA_STRING } }) as CallResult

describe('QA runtime phase pass 3 (§13.3): open bugs', () => {
  // Repro (built app): `principia backup list --limit 1 --json` → both backups, `nextCursor: null`, `truncated: false`;
  // `principia agent-context --json` says `"paged": false` for it. §8.1: every list takes --limit (default 50) and
  // --cursor. The rotation alone keeps up to 24 + 14 + 3 × 10 = 68 backups, past the default page of 50.
  it.fails('backup list pages like every other list (§8.1)', () => {
    expect(byPath(['backup', 'list'])?.list).toBeTruthy()
  })

  // Repro: `principia mcp` with the founder's token, tools/list → `principia_backup_verify` and
  // `principia_backup_restore` have `inputSchema.properties` without `id` (restore: only `request_id`), though both
  // fail with "A backup id is required" without one. An MCP client cannot know to send it. (The same gap: approval
  // show|approve|deny, activity show|undo, request show, skills get, chat start's prompt, task create's title.)
  it.fails('the input schema of backup verify and backup restore names their id', () => {
    for (const p of [['backup', 'verify'], ['backup', 'restore']]) {
      const spec = byPath(p)!
      const schema = inputSchemaOf(spec) as { properties?: Record<string, unknown> } | null
      expect(schema?.properties?.id, p.join(' ')).toBeTruthy()
    }
  })

  // Repro (built app): `principia watch > w.out & principia backup restore <id> --yes` → the restart ends the watch
  // with exit 0 and no `stream:closed` line: a supervising agent cannot tell "Principia restarted, reconnect" from a
  // normal end. The quit path calls CommandSocket.close(), which only stops accepting; live streams are cut by the
  // process exit.
  it.fails('closing the command socket (quit, restore, restart) ends live watch streams with stream:closed', async () => {
    const sock = path.join(dir, 'p.sock')
    const s = await startCommandSocket({ path: sock, handle: async () => ok('watch') })
    const lines: unknown[] = []
    const w = callStream(sock, { v: 1, command: ['watch'] }, () => undefined, (l) => void lines.push(l))
    try {
      await new Promise((r) => setTimeout(r, 100))
      void s.close()
      await Promise.race([w.done, new Promise((r) => setTimeout(r, 1000))])
      expect(lines).toContainEqual(expect.objectContaining({ event: 'stream:closed' }))
    } finally {
      w.close()
    }
  })

  // Same repro, the CLI side: when the connection drops without `stream:closed` (Principia quit, crashed or restarted),
  // `principia watch` exits 0, as if the stream had ended on purpose.
  it.fails('principia watch exits non-zero when Principia goes away mid-stream', async () => {
    const sock = path.join(dir, 'raw.sock')
    const server = net.createServer((c) => {
      c.once('data', () => {
        c.write(`${JSON.stringify(ok('watch'))}\n`)
        // the app process dies: the connection is cut, no closing line
        setTimeout(() => c.destroy(), 50)
      })
    })
    await new Promise<void>((r) => server.listen(sock, r))
    try {
      const io = {
        env: { PRINCIPIA_SOCKET: sock, PRINCIPIA_TOKEN: 'pct_x', HIVE_SPAWN_ID: 's_x' },
        out: () => undefined,
        err: () => undefined,
        call: callOnce,
        stream: (s: string, e: Parameters<typeof callStream>[1], onReply: (r: CallResult) => void, onLine: (l: unknown) => void) => callStream(s, e, onReply, onLine).done
      }
      const code = await run(['watch'], io)
      expect(code).not.toBe(EXIT.ok)
    } finally {
      server.close()
    }
  })
})

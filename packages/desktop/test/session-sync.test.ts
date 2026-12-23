import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ParsedSession, SessionFile } from '@principia/server/sessions'
import {
  batches,
  changedDigests,
  differs,
  digestBytes,
  fitDigest,
  loadMemo,
  saveMemo,
  SessionSync,
  skipReason,
  SyncSchedule,
  type Memo,
  type SessionDigest,
  type SyncOutcome,
} from '../src/session-sync.ts'
import { findGit } from '../src/session-sync-host.ts'

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString()

function session(id: string, o: Partial<ParsedSession> = {}): ParsedSession {
  return {
    cli: 'claude',
    sessionId: id,
    title: `about ${id}`,
    cwd: '/Users/me/code/app',
    startedAt: at(0),
    updatedAt: at(5),
    messages: [
      { role: 'user', text: `hello ${id}`, at: at(0) },
      { role: 'assistant', text: 'hi', at: at(5) },
    ],
    ...o,
  }
}

const file = (path: string, mtimeMs: number, size = 100): SessionFile => ({ cli: 'claude', path, mtimeMs, size })

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const x of it) out.push(x)
  return out
}

function scan(o: { files: SessionFile[]; sessions: Record<string, ParsedSession | null>; held?: Record<string, string>; memo?: Memo; exclude?: string[] }) {
  const parse = vi.fn(async (f: SessionFile) => o.sessions[f.path] ?? null)
  const memo = o.memo ?? {}
  const run = () => collect(changedDigests({ files: o.files, memo, held: o.held ?? {}, parse, repoOf: async () => 'github.com/me/app', exclude: o.exclude ?? [] }))
  return { parse, memo, run }
}

describe('what is sent', () => {
  it('sends sessions the server lacks or holds at another updatedAt, newest file first', async () => {
    const s = scan({
      files: [file('/a', 1), file('/b', 3), file('/c', 2)],
      sessions: { '/a': session('A'), '/b': session('B'), '/c': session('C', { updatedAt: at(9) }) },
      held: { A: at(5), C: at(5) },
    })
    const out = await s.run()
    expect(out.map((d) => d.sessionId)).toEqual(['B', 'C'])
    expect(out[0]!.repo).toBe('github.com/me/app')
  })

  it('compares times, not strings', () => {
    expect(differs('2026-12-01T10:05:00.000Z', '2026-12-01T10:05:00Z')).toBe(false)
    expect(differs('2026-12-01T10:05:00.000Z', undefined)).toBe(true)
    expect(differs('2026-12-01T10:05:00.000Z', '2026-12-01T10:06:00.000Z')).toBe(true)
  })

  it('does not read a file again when its (mtime, size) and the server agree', async () => {
    const files = [file('/a', 1), file('/b', 2)]
    const sessions = { '/a': session('A'), '/b': session('B') }
    const s = scan({ files, sessions })
    expect(await s.run()).toHaveLength(2)
    expect(s.parse).toHaveBeenCalledTimes(2)
    // the server now holds both
    const again = scan({ files, sessions, held: { A: at(5), B: at(5) }, memo: s.memo })
    expect(await again.run()).toEqual([])
    expect(again.parse).not.toHaveBeenCalled()
    // one file grew: only it is read
    const grown = scan({ files: [file('/a', 1), file('/b', 5, 200)], sessions: { ...sessions, '/b': session('B', { updatedAt: at(7) }) }, held: { A: at(5), B: at(5) }, memo: s.memo })
    expect((await grown.run()).map((d) => d.sessionId)).toEqual(['B'])
    expect(grown.parse).toHaveBeenCalledTimes(1)
  })

  it('forgets files that are gone and remembers empty ones', async () => {
    const memo: Memo = { '/gone': { mtimeMs: 1, size: 1, sessionId: 'G', updatedAt: at(1) } }
    const s = scan({ files: [file('/empty', 1)], sessions: { '/empty': null }, memo })
    expect(await s.run()).toEqual([])
    expect(Object.keys(memo)).toEqual(['/empty'])
    expect(memo['/empty']!.skip).toBe('empty')
    const again = scan({ files: [file('/empty', 1)], sessions: {}, memo })
    await again.run()
    expect(again.parse).not.toHaveBeenCalled()
  })

  it('sends only the newest of two files with the same session id', async () => {
    const files = [file('/old', 1), file('/new', 2)]
    const sessions = { '/old': session('S', { updatedAt: at(1) }), '/new': session('S', { updatedAt: at(8) }) }
    const s = scan({ files, sessions })
    expect((await s.run()).map((d) => d.updatedAt)).toEqual([at(8)])
    // the server holds the newest: the older file never goes over it
    const again = scan({ files, sessions, held: { S: at(8) }, memo: s.memo })
    expect(await again.run()).toEqual([])
  })

  it('skips temp dirs and the app server’s own folder', async () => {
    expect(skipReason('/private/tmp/x', [])).toBe('temp')
    expect(skipReason('/tmp', [])).toBe('temp')
    expect(skipReason('/var/folders/ab/T/vitest', [])).toBe('temp')
    expect(skipReason('/tmpfoo/x', [])).toBe(null)
    expect(skipReason('/Users/me/Library/Application Support/Principia 2/server/worktrees/app/w1', ['/Users/me/Library/Application Support/Principia 2'])).toBe('excluded')
    expect(skipReason('/Users/me/code', ['/Users/me/Library/Application Support/Principia 2'])).toBe(null)
    expect(skipReason(null, [])).toBe(null)
    const s = scan({
      files: [file('/t', 1), file('/p', 2), file('/k', 3)],
      sessions: { '/t': session('T', { cwd: '/private/tmp/run' }), '/p': session('P', { cwd: '/P2/server/worktrees/x' }), '/k': session('K') },
      exclude: ['/P2'],
    })
    expect((await s.run()).map((d) => d.sessionId)).toEqual(['K'])
    expect(s.memo['/t']!.skip).toBe('temp')
  })

  it('keeps the memo on disk', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'pss-')), 'sub', 'memo.json')
    expect(loadMemo(f)).toEqual({})
    saveMemo(f, { '/a': { mtimeMs: 1, size: 2, sessionId: 'A', updatedAt: at(1) } })
    expect(loadMemo(f)['/a']!.sessionId).toBe('A')
  })
})

describe('digests and batches', () => {
  const digest = (id: string, chars: number): SessionDigest => fitDigest(session(id, { messages: [{ role: 'user', text: 'x'.repeat(chars), at: at(1) }] }), null, 10_000_000)!

  it('fits a digest under the byte cap, newest text kept', () => {
    // 3-byte characters: 150k of them is 450 KB
    const msgs = Array.from({ length: 30 }, (_, i) => ({ role: 'user' as const, text: `${i}:${'語'.repeat(5000)}`, at: at(1) }))
    const d = fitDigest(session('W', { messages: msgs }), null, 100_000)!
    expect(digestBytes(d)).toBeLessThanOrEqual(100_000)
    expect(d.messages.at(-1)!.text.startsWith('29:')).toBe(true)
  })

  it('caps the number of messages', () => {
    const msgs = Array.from({ length: 6000 }, (_, i) => ({ role: 'user' as const, text: `m${i}`, at: at(1) }))
    const d = fitDigest(session('M', { messages: msgs }), null, 10_000_000)!
    expect(d.messages).toHaveLength(5000)
    expect(d.messages[0]!.text).toBe('m0')
    expect(d.messages.at(-1)!.text).toBe('m5999')
  })

  it('refuses a session id the server would refuse', () => {
    expect(fitDigest(session('x'.repeat(201)), null, 1000)).toBeNull()
  })

  it('splits under the byte cap and the item cap', async () => {
    async function* src(ds: SessionDigest[]) {
      yield* ds
    }
    const big = Array.from({ length: 5 }, (_, i) => digest(`B${i}`, 250_000))
    const byBytes = await collect(batches(src(big), { maxBytes: 600_000, maxItems: 200 }))
    expect(byBytes.map((b) => b.length)).toEqual([2, 2, 1])
    for (const b of byBytes) expect(Buffer.byteLength(JSON.stringify({ machine: 'Mac', items: b }))).toBeLessThan(600_000)
    const small = Array.from({ length: 450 }, (_, i) => digest(`S${i}`, 10))
    const byItems = await collect(batches(src(small), { maxBytes: 600_000, maxItems: 200 }))
    expect(byItems.map((b) => b.length)).toEqual([200, 200, 50])
    expect(await collect(batches(src([])))).toEqual([])
  })
})

describe('one sync', () => {
  it('asks what the server holds, sends the batches, and reports', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const statuses: unknown[] = []
    const sync = new SessionSync({
      ready: () => true,
      call: async (name, args) => {
        calls.push({ name, args })
        return name === 'session.import.state' ? { machine: 'Mac', items: { A: at(1), B: at(1) } } : { imported: 1 }
      },
      digests: async function* (held) {
        expect(held).toEqual({ A: at(1), B: at(1) })
        yield [fitDigest(session('B'), null, 1e7)!, fitDigest(session('C'), null, 1e7)!]
        yield [fitDigest(session('D'), null, 1e7)!]
      },
      onStatus: (s) => statuses.push(s),
      log: () => {},
      now: () => new Date(at(30)),
    })
    expect(await sync.run()).toBe('ok')
    expect(calls.map((c) => c.name)).toEqual(['session.import.state', 'session.import', 'session.import'])
    expect(calls[1]!.args.machine).toBe('Mac')
    expect(sync.status()).toEqual({ running: false, lastSyncAt: at(30), sessions: 4, sent: 3, error: null })
  })

  it('is idle without the page and reports a failure', async () => {
    let ready = false
    const sync = new SessionSync({
      ready: () => ready,
      call: async () => {
        throw new Error('server offline')
      },
      digests: async function* () {},
      onStatus: () => {},
      log: () => {},
    })
    expect(await sync.run()).toBe('idle')
    ready = true
    expect(await sync.run()).toBe('failed')
    expect(sync.status().error).toBe('server offline')
  })
})

describe('the schedule', () => {
  afterEach(() => vi.useRealTimers())

  it('runs when kicked, then every 10 minutes; sooner after a failure; waits for a kick when idle', async () => {
    vi.useFakeTimers()
    const outcomes: SyncOutcome[] = ['ok', 'failed', 'ok', 'idle']
    const run = vi.fn(async () => outcomes.shift() ?? 'ok')
    const s = new SyncSchedule({ run, intervalMs: 600_000, retryMs: 120_000 })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(run).not.toHaveBeenCalled()
    s.kick(5000)
    await vi.advanceTimersByTimeAsync(4999)
    expect(run).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(1) // ok
    await vi.advanceTimersByTimeAsync(599_999)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2) // failed
    await vi.advanceTimersByTimeAsync(120_000)
    expect(run).toHaveBeenCalledTimes(3) // ok
    await vi.advanceTimersByTimeAsync(600_000)
    expect(run).toHaveBeenCalledTimes(4) // idle
    expect(s.pending).toBe(false)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(run).toHaveBeenCalledTimes(4)
    s.kick()
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(5)
    s.stop()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(run).toHaveBeenCalledTimes(5)
  })

  it('never runs twice at once', async () => {
    vi.useFakeTimers()
    let release: () => void = () => {}
    const run = vi.fn(() => new Promise<SyncOutcome>((r) => (release = () => r('ok'))))
    const s = new SyncSchedule({ run, intervalMs: 600_000 })
    s.kick()
    await vi.advanceTimersByTimeAsync(0)
    s.kick()
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(run).toHaveBeenCalledTimes(2)
    s.stop()
  })
})

describe('git', () => {
  it('prefers a git that will not ask to install the Command Line Tools', () => {
    expect(findGit((p) => p === '/usr/local/bin/git')).toBe('/usr/local/bin/git')
    expect(findGit(() => false)).toBeNull()
  })
})

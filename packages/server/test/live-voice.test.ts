import { appendFileSync, writeFileSync } from 'node:fs'
import type { LiveMessage } from '@principia/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { machineInfo, parseMeminfo } from '../src/machine.ts'
import { geminiEngine, transcribePrompt, Voice, type VoiceEngine } from '../src/voice.ts'
import { agentCaller, type Harness, harness, hook, OWNER, project, transcriptFile } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

async function launched(over: Record<string, unknown> = {}) {
  h = await harness(over)
  const p = await project(h)
  const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'go', worktree: 'main' })
  return { h, p, a }
}
const display = (index: number, delta: string, final = false, more = {}) => ({ hook_event_name: 'MessageDisplay', message_id: 'm1', index, delta, final, ...more })

describe('a reply as it is written', () => {
  it('reaches a client that asked for it, whole so far, and nobody else', async () => {
    const { h, a } = await launched()
    const open = async (topics: string[]) => {
      const got: any[] = []
      const c = h.srv.stream.attachVirtual(OWNER, (t) => got.push(JSON.parse(t)))
      c.receive(JSON.stringify({ t: 'hello', protocol: '2.0' }))
      c.receive(JSON.stringify({ t: 'sub', topics }))
      await new Promise((r) => setImmediate(r))
      return () => got.filter((m) => m.t === 'agent.live').map((m) => m.live as LiveMessage)
    }
    const fresh = await open(['*', 'agent.live'])
    const old = await open(['*'])
    await hook(h, a.id, display(0, 'Hello\n'))
    const late = await open(['agent.live'])
    await hook(h, a.id, display(1, 'world', true))
    expect(fresh().map((l) => [l.text, l.final])).toEqual([['Hello\n', false], ['Hello\nworld', true]])
    expect(late().map((l) => l.text)).toEqual(['Hello\n', 'Hello\nworld'])
    expect(old()).toEqual([])
    // it is not an agent's state, and a subagent's text is not the reply
    expect(h.srv.services.agents.get(a.id).state).toBe('busy')
    await hook(h, a.id, display(0, 'sub', true, { message_id: 'm2', agent_id: 'x' }))
    expect(fresh()).toHaveLength(2)
  })

  it('never carries a project secret, even one cut across two batches', async () => {
    const { h, p, a } = await launched()
    await h.ok('project.env.set', { projectId: p.id, key: 'K', value: 'supersecretvalue' })
    const seen: string[] = []
    h.srv.services.agents.onLive((l) => seen.push(l.text))
    await hook(h, a.id, display(0, 'key: supersecret'))
    await hook(h, a.id, display(1, 'value!', true))
    expect(seen.at(-1)).toBe('key: [redacted]!')
  })

  it('stops at a lost piece, keeps no more than its limit, and ends with the turn', async () => {
    const { h, a } = await launched()
    const seen: LiveMessage[] = []
    h.srv.services.agents.onLive((l) => seen.push(l))
    await hook(h, a.id, display(1, 'tail without a start'))
    expect(seen).toEqual([])
    await hook(h, a.id, display(0, 'one ', false, { message_id: 'm9' }))
    await hook(h, a.id, display(2, 'three', false, { message_id: 'm9' }))
    expect(seen.at(-1)!.text).toBe('one ')
    await hook(h, a.id, display(1, 'two ', false, { message_id: 'm9' }))
    expect(seen.at(-1)!.text).toBe('one two three')
    for (let i = 3; i < 9; i++) await hook(h, a.id, display(i, 'x'.repeat(20_000), false, { message_id: 'm9' }))
    expect(seen.at(-1)!.text).toHaveLength(32_000)
    expect(h.srv.services.agents.liveNow()).toHaveLength(1)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    expect(h.srv.services.agents.liveNow()).toEqual([])
  })

  it('reads past a transcript line longer than one read', async () => {
    const { h, a } = await launched()
    const file = transcriptFile(h, a.id)
    const line = (text: string, more = {}) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...more }) + '\n'
    writeFileSync(file, line('before') + line('big one', { pad: 'p'.repeat(9 * 1024 * 1024) }) + line('after'))
    await hook(h, a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go', transcript_path: file, session_id: a.sessionId })
    await vi.waitFor(async () => expect((await h.ok('agent.read', { agentId: a.id })).items.map((i: any) => i.text)).toEqual(expect.arrayContaining(['before', 'big one', 'after'])), { timeout: 5000 })
  })

  it('follows the transcript file between hooks', async () => {
    const { h, a } = await launched()
    const file = transcriptFile(h, a.id)
    writeFileSync(file, '')
    await hook(h, a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go', transcript_path: file, session_id: a.sessionId })
    appendFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'after the hook' }] } }) + '\n')
    await vi.waitFor(async () => expect((await h.ok('agent.read', { agentId: a.id })).items.map((i: any) => i.text)).toContain('after the hook'), { timeout: 3000 })
  })
})

const engine = (name: string, fn: VoiceEngine['transcribe']): VoiceEngine => ({ name, transcribe: fn })
const b64 = (s: string) => Buffer.from(s).toString('base64')

describe('voice.transcribe', () => {
  it('puts the parts together, falls back to the next engine, knows project names, and keeps audio out of the audit log', async () => {
    const heard: { audio: string; words: string[] }[] = []
    const voice = new Voice([
      engine('down', () => Promise.reject(new Error('503'))),
      engine('up', async (a, _m, words) => (heard.push({ audio: a.toString(), words }), ' hola bro ')),
    ])
    const { h } = await launched({ voice })
    const send = (part: number, s: string) => h.ok('voice.transcribe', { uploadId: 'upload-1', part, parts: 2, mime: 'audio/mp4', audio: b64(s) })
    expect(await send(1, 'WORLD')).toEqual({ text: null })
    expect(await send(0, 'HELLO')).toEqual({ text: 'hola bro' })
    // the answer was lost on the way: asking again does not transcribe again
    expect(await send(0, 'HELLO')).toEqual({ text: 'hola bro' })
    expect(heard).toHaveLength(1)
    expect(heard[0]).toMatchObject({ audio: 'HELLOWORLD' })
    expect(heard[0]!.words).toContain('Demo')
    const log = JSON.stringify(await h.ok('audit.list', { cmd: 'voice.transcribe' })) + h.logs.join('')
    expect(log).not.toContain(b64('HELLO'))
  })

  it('says so when no engine works, and agents may not call it', async () => {
    const { h, a } = await launched({ voice: new Voice([engine('down', () => Promise.reject(new Error('503')))]) })
    const args = { uploadId: 'upload-2', part: 0, parts: 1, mime: 'audio/webm', audio: b64('x') }
    expect(await h.call('voice.transcribe', args)).toMatchObject({ status: 'error', error: { code: 'conflict' } })
    expect(await h.call('voice.transcribe', args, { caller: agentCaller(h, a.id) })).toMatchObject({ status: 'error', error: { code: 'forbidden' } })
  })

  it('Gemini: silence is empty, a cut answer is a failure, the key stays out of the URL', async () => {
    let url = ''
    const gem = (body: unknown) => geminiEngine({ apiKey: 'KEY', model: 'm', fetch: (async (u: string) => ((url = u), Response.json(body))) as never })
    const answer = (text: string, finishReason = 'STOP') => ({ candidates: [{ finishReason, content: { parts: [{ text }] } }] })
    expect(await gem(answer('[silence]')).transcribe(Buffer.from('x'), 'audio/mp4', [])).toBe('')
    expect(await gem(answer('hola')).transcribe(Buffer.from('x'), 'audio/mp4', [])).toBe('hola')
    await expect(gem(answer('ho', 'MAX_TOKENS')).transcribe(Buffer.from('x'), 'audio/mp4', [])).rejects.toThrow(/early/)
    expect(url).not.toContain('KEY')
    expect(transcribePrompt(['PapeleoYa'])).toContain('PapeleoYa')
  })
})

describe('server.machine', () => {
  it('reads this machine', async () => {
    const { h } = await launched()
    const m = await h.ok('server.machine')
    expect(m.cpu.cores).toBeGreaterThan(0)
    expect(m.disk.total).toBeGreaterThan(m.disk.used)
    expect((await machineInfo(h.dir)).memory.total).toBeGreaterThan(1e9)
  })
  it('counts the cache Linux gives back as free', () => {
    expect(parseMeminfo('MemTotal:  1000 kB\nMemFree: 10 kB\nMemAvailable:  900 kB\nSwapTotal: 0 kB\n')).toEqual({ memory: { total: 1024000, used: 102400 }, swap: null })
  })
})

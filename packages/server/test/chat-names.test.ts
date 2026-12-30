import { appendFileSync, writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Harness, harness, hook, project, transcriptFile } from './helpers.ts'

let h: Harness
afterEach(() => h?.close())

const line = (o: unknown): string => JSON.stringify(o) + '\n'
const title = (t: string): string => line({ type: 'ai-title', aiTitle: t, sessionId: 's' })
const said = (t: string): string => line({ type: 'user', message: { role: 'user', content: t } })
const PROMPT = 'Okay I need you to do the numbers for the domains'
const nameOf = (id: string): string => h.srv.services.agents.get(id).name

async function chat(over: Record<string, unknown> = {}): Promise<{ id: string; path: string; write: (s: string) => Promise<unknown> }> {
  const p = await project(h, `P${Math.random()}`)
  const a = await h.ok('agent.launch', { projectId: p.id, prompt: PROMPT, worktree: 'main', ...over })
  const path = transcriptFile(h, a.id)
  writeFileSync(path, said(PROMPT))
  const write = (s: string) => {
    appendFileSync(path, s)
    return hook(h, a.id, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, transcript_path: path })
  }
  await write('')
  return { id: a.id, path, write }
}

describe('chat names', () => {
  it("takes Claude Code's title when nobody named the chat, and follows it", async () => {
    h = await harness()
    const c = await chat()
    expect(nameOf(c.id)).toBe('Okay I need you to do')
    const seen: string[] = []
    h.srv.services.core.bus.subscribe((e) => void (e.body.type === 'agent.updated' && seen.push(e.body.agent.name)))
    await c.write(title('Domain  spend\nanalysis') + title('Domain spend analysis'))
    expect(nameOf(c.id)).toBe('Domain spend analysis')
    expect(seen).toContain('Domain spend analysis')
    await c.write(title('Domain profit') + line({ type: 'ai-title', aiTitle: 7 }) + title('   '))
    expect(nameOf(c.id)).toBe('Domain profit')
    await c.write(title('x'.repeat(200)))
    expect(nameOf(c.id)).toBe('x'.repeat(80))
  })

  it('keeps a name somebody chose, at the start or later', async () => {
    h = await harness()
    const named = await chat({ name: 'mine' })
    await named.write(title('Not this'))
    expect(nameOf(named.id)).toBe('mine')
    const c = await chat()
    await c.write(title('First'))
    await h.ok('agent.update', { agentId: c.id, avatar: null })
    await c.write(title('Second'))
    expect(nameOf(c.id)).toBe('Second')
    await h.ok('agent.update', { agentId: c.id, name: 'Domains' })
    await c.write(title('Third'))
    expect(nameOf(c.id)).toBe('Domains')
  })

  it('names the chats made before this once, from their files, except the ones with a chosen name', async () => {
    h = await harness()
    const old = await chat()
    const renamed = await chat({ name: 'Domains' })
    const gone = await chat()
    const db = h.srv.services.core.db
    appendFileSync(old.path, title('Early') + 'not json "ai-title"\n' + title('Domain spend analysis'))
    appendFileSync(renamed.path, title('Nope'))
    db.run('UPDATE agents SET auto_name = NULL, transcript_offset = 999999')
    db.run(`UPDATE agents SET transcript_path = '/nowhere.jsonl' WHERE id = :id`, { id: gone.id })
    const before = h.srv.services.agents.get(old.id).updatedAt
    h.clock.advance(60_000)
    await h.restart()
    await vi.waitFor(() => expect(h.srv.services.core.db.all('SELECT 1 FROM agents WHERE auto_name IS NULL')).toHaveLength(0))
    expect([nameOf(old.id), nameOf(renamed.id), nameOf(gone.id)]).toEqual(['Domain spend analysis', 'Domains', 'Okay I need you to do'])
    // a better name is not news from the chat
    expect(h.srv.services.agents.get(old.id).updatedAt).toBe(before)
  })
})

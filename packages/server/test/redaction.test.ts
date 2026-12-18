import { describe, expect, it, afterEach } from 'vitest'
import { createLogger } from '../src/log.ts'
import { Redactor } from '../src/redact.ts'
import { type Harness, harness, hook, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

describe('secret redaction', () => {
  it('replaces known values anywhere and blanks secret-named fields', () => {
    const r = new Redactor()
    r.setSecrets(['s3cr3t-value', 'ab'])
    expect(r.string('url=https://x:s3cr3t-value@y')).toBe('url=https://x:[redacted]@y')
    expect(r.string('ab stays (too short to be a secret)')).toBe('ab stays (too short to be a secret)')
    expect(r.value({ apiKey: 'zzz', nested: { password: 'p', note: 'has s3cr3t-value' }, list: ['s3cr3t-value'] })).toEqual({
      apiKey: '[redacted]',
      nested: { password: '[redacted]', note: 'has [redacted]' },
      list: ['[redacted]'],
    })
    expect(r.args('project.env.set', { projectId: 'p', key: 'K', value: 'v' })).toEqual({ projectId: 'p', key: 'K', value: '[redacted]' })
  })

  it('the logger redacts messages, fields and errors', () => {
    const r = new Redactor()
    r.setSecrets(['tok_live_999'])
    const lines: string[] = []
    const log = createLogger(r, { write: (l) => lines.push(l) })
    log.info('using tok_live_999', { token: 'x', err: new Error('bad tok_live_999') })
    expect(lines.join('')).not.toContain('tok_live_999')
    expect(JSON.parse(lines[0]!)).toMatchObject({ msg: 'using [redacted]', token: '[redacted]', err: 'bad [redacted]' })
  })

  it('env values never reach events, approvals, the transcript, results or errors', async () => {
    h = await harness()
    const p = await project(h)
    const secret = 'ghp_0123456789abcdefSECRET'
    const set = await h.ok('project.env.set', { projectId: p.id, key: 'GITHUB_TOKEN', value: secret })
    expect(set).toEqual({ envKeys: ['GITHUB_TOKEN'] })
    expect(JSON.stringify(await h.ok('project.get', { projectId: p.id }))).not.toContain(secret)
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' })
    expect(h.daemon.last().env.GITHUB_TOKEN).toBe(secret) // injected at spawn only
    const reply = hook(h, a.id, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: `curl -H "Authorization: ${secret}"` } })
    await new Promise((r) => setTimeout(r, 5))
    const [ap] = (await h.ok('approval.list', {})).items
    await h.ok('approval.decide', { approvalId: ap.id, decision: 'deny' })
    await reply
    await hook(h, a.id, { hook_event_name: 'Notification', message: `stuck on ${secret}`, notification_type: 'idle_prompt' })
    const everything = JSON.stringify([
      h.srv.core.db.all('SELECT * FROM events'),
      h.srv.core.db.all('SELECT * FROM approvals'),
      h.srv.core.db.all('SELECT * FROM inbox'),
      h.srv.core.db.all('SELECT * FROM audit'),
      h.srv.core.db.all('SELECT * FROM agents'),
      h.logs,
    ])
    expect(everything).not.toContain(secret)
  })
})

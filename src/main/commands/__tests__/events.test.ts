/** CLI-FIRST.md §9 (scoping): which business an event belongs to, and who may see it on watch. */
import { COMMAND_SCHEMA_STRING } from '../../../shared/commands/version'
import { describe, expect, it } from 'vitest'
import { FOUNDER_CLI } from '../../../shared/commands/types'
import { eventCompany, eventVisible } from '../events'
import { dbScopeHost } from '../scope'
import { AGENT_A, CO_A, CO_B, GENERAL, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip

d('event scoping (§9)', () => {
  it('finds the business from the payload, its row or an id in it', () => {
    const f = makeFixture()
    const host = dbScopeHost(f.db)
    expect(eventCompany('session:updated', { id: 's_agentb', companyId: CO_B }, host)).toBe(CO_B)
    expect(eventCompany('ask:updated', { ask: { companyId: CO_A } }, host)).toBe(CO_A)
    expect(eventCompany('pty:exit', { sessionId: 's_agenta' }, host)).toBe(CO_A)
    expect(eventCompany('session:updated', { id: 's_agentb' }, host)).toBe(CO_B)
    expect(eventCompany('settings:changed', { theme: 'dark' }, host)).toBe('global')
  })
  it('the founder and General see everything; an agent only its business; window-only events never', () => {
    expect(eventVisible(FOUNDER_CLI, 'session:updated', CO_B)).toBe(true)
    expect(eventVisible(GENERAL, 'session:updated', CO_B)).toBe(true)
    expect(eventVisible(AGENT_A, 'session:updated', CO_A)).toBe(true)
    expect(eventVisible(AGENT_A, 'session:updated', CO_B)).toBe(false)
    expect(eventVisible(AGENT_A, 'settings:changed', 'global')).toBe(false)
    expect(eventVisible(FOUNDER_CLI, 'pty:data', CO_A)).toBe(false)
    expect(eventVisible(FOUNDER_CLI, 'chat:ops', CO_A)).toBe(false)
  })
})

d('agent-context (§10)', () => {
  it('lists exactly what the caller may run', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: ['agent-context'] }, { kind: 'caller', caller: AGENT_A })
    const ctx = (r.ok && 'result' in r ? r.result : null) as { schemaVersion: string; caller: { kind: string; business: { id: string } }; commands: { command: string }[]; commandsHash: string }
    expect(ctx.schemaVersion).toBe(COMMAND_SCHEMA_STRING)
    expect(ctx.caller).toMatchObject({ kind: 'agent', business: { id: CO_A } })
    const names = ctx.commands.map((c) => c.command)
    expect(names).toContain('task create')
    expect(names).not.toContain('keys set')
    expect(names).not.toContain('chat answer')
    expect(names).not.toContain('ask answer')
    expect(ctx.commandsHash).toMatch(/^[0-9a-f]{16}$/)
    const founder = await f.layer.call({ v: 1, command: ['agent-context'] }, { kind: 'caller', caller: FOUNDER_CLI })
    const fnames = ((founder.ok && 'result' in founder ? founder.result : null) as { commands: { command: string }[] }).commands.map((c) => c.command)
    expect(fnames).toContain('keys set')
    expect(fnames.length).toBeGreaterThan(names.length)
  })
})

import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import * as P from '../src/index.ts'
import * as F from './fixtures.ts'

/** parse -> JSON -> parse gives the same value, and the parsed value equals the fixture (no lossy transforms). */
function roundTrip<S extends z.ZodType>(schema: S, value: unknown): void {
  const first = schema.parse(value)
  const wire = JSON.parse(JSON.stringify(first))
  const second = schema.parse(wire)
  expect(second).toEqual(first)
  expect(first).toEqual(value)
}

describe('entities round-trip', () => {
  const cases: [string, z.ZodType, unknown][] = [
    ['Project', P.Project, F.project],
    ['Worktree', P.Worktree, F.worktree],
    ['Agent', P.Agent, F.agent],
    ['Run', P.Run, F.run],
    ['Routine', P.Routine, F.routine],
    ['Approval', P.Approval, F.approval],
    ['InboxItem', P.InboxItem, F.inboxItem],
    ['Device', P.Device, F.device],
    ['Contact', P.Contact, F.contact],
    ['PeerMessage', P.PeerMessage, F.peerMessage],
    ['Share', P.Share, F.share],
    ['AuditEvent', P.AuditEvent, F.auditEvent],
    ['Backup', P.Backup, F.backup],
    ['ServerIdentity', P.ServerIdentity, F.identity],
  ]
  for (const [name, schema, value] of cases) it(name, () => roundTrip(schema, value))

  it('every AgentState round-trips and unknown ones fail', () => {
    for (const s of P.AGENT_STATES) roundTrip(P.Agent, { ...F.agent, state: s })
    expect(P.AGENT_STATES).toEqual(['idle', 'busy', 'needs_input', 'needs_permission', 'compacting', 'done', 'failed', 'interrupted'])
    expect(P.Agent.safeParse({ ...F.agent, state: 'thinking' }).success).toBe(false)
  })

  it('every origin and actor kind round-trips', () => {
    const origins = [
      { kind: 'owner', deviceId: null },
      { kind: 'agent', agentId: F.ids.agent2 },
      { kind: 'routine', routineId: F.ids.routine, runId: F.ids.run },
      { kind: 'peer', contactId: F.ids.contact, peerMessageId: F.ids.peerMessage },
    ]
    for (const origin of origins) roundTrip(P.Agent, { ...F.agent, origin })
    const actors = [{ kind: 'owner', deviceId: F.ids.device }, { kind: 'peer', contactId: F.ids.contact }, { kind: 'guest', shareId: F.ids.share }, { kind: 'system' }]
    for (const actor of actors) roundTrip(P.AuditEvent, { ...F.auditEvent, actor })
  })

  it('every peer payload round-trips', () => {
    const payloads = [
      { kind: 'reply', requestId: 'r1', status: 'done', text: 'looks safe' },
      { kind: 'invite_accept', inviteSecret: 's', identity: F.identity, name: 'Ana' },
      { kind: 'share', shareId: F.ids.share, mode: 'work', agentName: 'fix-bug', url: 'https://x/g/1' },
      { kind: 'revoke' },
    ]
    for (const payload of payloads) roundTrip(P.PeerPayload, payload)
  })

  it('routine: policies, cron and time zone are checked', () => {
    roundTrip(P.Routine, { ...F.routine, missedPolicy: 'skip', overlapPolicy: 'queue', importedFrom: null })
    expect(P.Routine.safeParse({ ...F.routine, trigger: { kind: 'cron', cron: '0 9 * *', tz: 'UTC' } }).success).toBe(false)
    expect(P.Routine.safeParse({ ...F.routine, trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'Mars/Olympus' } }).success).toBe(false)
    expect(P.Routine.safeParse({ ...F.routine, missedPolicy: 'run_all' }).success).toBe(false)
  })

  it('agent limits fill their defaults', () => {
    expect(P.AgentLimits.parse({})).toEqual(F.limits)
  })

  it('ids carry their kind', () => {
    const id = P.newId('agent')
    expect(P.AgentId.safeParse(id).success).toBe(true)
    expect(P.ProjectId.safeParse(id).success).toBe(false)
    expect(P.newId('run', 1000) < P.newId('run', 2000)).toBe(true)
  })
})

describe('API envelopes round-trip', () => {
  it('CmdRequest', () => {
    roundTrip(P.CmdRequest, { cmd: 'agent.launch', args: { projectId: F.ids.project, prompt: 'go' }, idempotencyKey: 'tap-123456', wait: 30 })
    expect(P.CmdRequest.parse({ cmd: 'status' })).toEqual({ cmd: 'status', args: {}, wait: 0 })
  })

  it('CmdResponse variants', () => {
    const meta = { cmd: 'agent.get', requestId: 'req_1', protocol: P.PROTOCOL_VERSION, replayed: false, durationMs: 3 }
    roundTrip(P.CmdResponse, { status: 'ok', result: F.agent, meta })
    roundTrip(P.CmdResponse, { status: 'pending_approval', approval: F.approval, meta })
    roundTrip(P.CmdResponse, { status: 'error', error: { code: 'not_found', message: 'no such agent', hint: 'principia agent list' }, meta })
    expect(P.CmdResponse.safeParse({ status: 'error', error: { code: 'nope', message: 'x' }, meta }).success).toBe(false)
  })

  it('every command result fixture validates against its schema', () => {
    const samples: Partial<Record<P.CommandName, unknown>> = {
      'agent.get': F.agent,
      'agent.list': { items: [F.agent], next: null },
      'agent.subagents': { items: [{ id: 'a1', name: 'Review the diff', kind: 'Explore', model: 'claude-haiku-5-5', status: 'running', startedAt: F.agent.createdAt, lastActivityAt: F.agent.createdAt, endedAt: null, tokens: 1200, outputTokens: 200, toolUses: 3, now: 'Bash ls', depth: 1 }], running: 1, total: 1, tokens: 1200 },
      'agent.wait': { agent: F.agent, timedOut: false },
      'agent.send': { agent: F.agent, delivery: 'queued' },
      'routine.get': F.routine,
      'approval.decide': F.approval,
      'inbox.list': { items: [F.inboxItem], next: 'c1' },
      'device.pair.complete': { device: F.device, token: 't'.repeat(40) },
      'contact.get': F.contact,
      'peer.send': { ...F.peerMessage, direction: 'out', status: 'sent' },
      'share.create': F.share,
      'audit.list': { items: [F.auditEvent], next: null },
      'backup.run': F.backup,
      'routine.delete': { ok: true },
    }
    for (const [name, value] of Object.entries(samples)) {
      const c = P.getCommand(name)!
      const r = c.result.safeParse(value)
      expect(r.success, `${name}: ${r.success ? '' : r.error.message}`).toBe(true)
      roundTrip(c.result, value)
    }
  })

  it('events and stream messages', () => {
    const ev = { seq: 7, at: F.T, body: { type: 'agent.updated', agent: F.agent } }
    roundTrip(P.PrincipiaEvent, ev)
    roundTrip(P.StreamServerMsg, { t: 'event', event: ev })
    roundTrip(P.StreamServerMsg, { t: 'term.data', agentId: F.ids.agent, start: 1024, data: '\u001b[32mok\u001b[0m\r\n' })
    roundTrip(P.StreamClientMsg, { t: 'sub', topics: ['agent', 'inbox.created'], since: 6 })
    roundTrip(P.StreamClientMsg, { t: 'term.input', agentId: F.ids.agent, data: 'y\r' })
    expect(P.topicMatches('agent', 'agent.updated')).toBe(true)
    expect(P.topicMatches('agent', 'agents.x')).toBe(false)
    expect(P.topicMatches('*', 'queue.updated')).toBe(true)
  })

  it('errors serialize', () => {
    const e = new P.PrincipiaError('invalid_args', 'bad', { details: [{ path: ['x'] }] })
    const back = P.PrincipiaError.from(JSON.parse(JSON.stringify(e)))
    expect(back.code).toBe('invalid_args')
    expect(back.details).toEqual([{ path: ['x'] }])
    expect(P.PrincipiaError.from(new Error('boom')).code).toBe('internal')
    expect(P.httpStatusOf('not_found')).toBe(404)
  })

  it('protocol version compatibility', () => {
    expect(P.isCompatible(P.PROTOCOL_VERSION)).toBe(true)
    expect(P.isCompatible(`${P.PROTOCOL_MAJOR}.99`)).toBe(true)
    expect(P.isCompatible('1.4')).toBe(false)
    expect(P.isCompatible('two')).toBe(false)
  })
})

describe('hooks', () => {
  const sid = 'b1f0c0de-0000-4000-8000-000000000000'
  const claude = (payload: Record<string, unknown>) => P.HookRequest.parse({ agentId: F.ids.agent, source: 'claude', payload: { session_id: sid, ...payload } })

  it('every Claude hook parses and keeps unknown fields', () => {
    const payloads = [
      { hook_event_name: 'SessionStart', source: 'resume' },
      { hook_event_name: 'UserPromptSubmit', prompt: 'hi' },
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } },
      { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm x' } },
      { hook_event_name: 'Notification', message: 'Claude needs your permission', notification_type: 'permission_prompt' },
      { hook_event_name: 'Stop', stop_hook_active: false },
      { hook_event_name: 'SubagentStop' },
      { hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: '' },
    ]
    for (const p of payloads) roundTrip(P.HookRequest, { agentId: F.ids.agent, source: 'claude', payload: { session_id: sid, ...p, future_field: 1 } })
  })

  it('maps hooks to states', () => {
    expect(P.stateFromHook('idle', claude({ hook_event_name: 'UserPromptSubmit', prompt: 'x' }))?.state).toBe('busy')
    expect(P.stateFromHook('busy', claude({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} }))).toEqual({ state: 'needs_permission', reason: 'permission', detail: 'Bash' })
    expect(P.stateFromHook('needs_permission', claude({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {} }))?.state).toBe('busy')
    expect(P.stateFromHook('busy', claude({ hook_event_name: 'Notification', message: 'Waiting for input', notification_type: 'idle_prompt' }))?.state).toBe('needs_input')
    expect(P.stateFromHook('busy', claude({ hook_event_name: 'PreCompact', trigger: 'auto' }))?.state).toBe('compacting')
    expect(P.stateFromHook('busy', claude({ hook_event_name: 'Stop' }))?.state).toBe('idle')
    expect(P.stateFromHook('done', claude({ hook_event_name: 'Stop' }))).toBeNull()
    expect(P.stateFromHook('interrupted', claude({ hook_event_name: 'SessionStart', source: 'resume' }))?.state).toBe('idle')
    const codex = P.HookRequest.parse({ agentId: F.ids.agent, source: 'codex', payload: { type: 'agent-turn-complete', 'thread-id': 't', 'last-assistant-message': 'done' } })
    expect(P.stateFromHook('busy', codex)?.state).toBe('idle')
  })
})

describe('relay', () => {
  it('envelopes and tunnel frames round-trip', () => {
    const env = { v: 1, id: 'env-0123456789abcdef', from: F.KEY, to: F.KEY, at: F.T, eph: F.KEY, nonce: 'AAAAAAAAAAAAAAAA', ct: 'Zm9v', sig: F.SIG }
    roundTrip(P.PeerEnvelope, env)
    roundTrip(P.MailboxGetResult, { envelopes: [{ seq: 1, envelope: env }], next: null })
    roundTrip(P.RelayServerMsg, { t: 'hello', v: 1, serverId: 'srv', key: F.KEY, at: F.T, sig: F.SIG })
    roundTrip(P.RelayToServerMsg, { t: 'open', conn: 'c1', deviceId: F.ids.device })
    roundTrip(P.TunnelHandshake, { t: 'hs1', v: 1, deviceId: F.ids.device, e: F.KEY })
    roundTrip(P.TunnelInner, { t: 'cmd', id: 1, req: { cmd: 'inbox.list', args: {}, wait: 0 } })
    roundTrip(P.PushSend, { serverId: 'srv', deviceId: F.ids.device, badge: 3, collapse: 'inbox' })
  })

  it('canonical JSON is key-order independent and signing excludes sig', () => {
    expect(P.canonicalJson({ b: 1, a: [{ d: 2, c: 3 }], u: undefined })).toBe('{"a":[{"c":3,"d":2}],"b":1}')
    const env = { v: 1, id: 'x', from: 'f', to: 't', at: F.T, eph: 'e', nonce: 'n', ct: 'c', sig: 's' } as unknown as P.PeerEnvelope
    expect(P.envelopeSigningString(env)).not.toContain('"sig"')
    expect(P.presenceSigningString(F.ids.approval, 'approve', F.T)).toBe(`principia-presence-v1\n${F.ids.approval}\napprove\n${F.T}`)
  })
})

describe('session daemon protocol', () => {
  const { daemon } = P
  it('spawn spec fills defaults and every method has schemas', () => {
    const spec = daemon.SpawnSpec.parse({ procId: 'agt_1-1', file: 'claude', args: ['--resume', 'x'], cwd: '/w', env: { PATH: '/usr/bin' } })
    expect(spec).toMatchObject({ cols: 120, rows: 40, memoryMaxMb: null, meta: {} })
    for (const [m, s] of Object.entries(daemon.DAEMON_METHODS)) {
      expect(typeof s.params.safeParse, m).toBe('function')
      expect(typeof s.result.safeParse, m).toBe('function')
    }
    expect(daemon.daemonSocketName()).toBe('daemon-v2.sock')
  })

  it('messages round-trip', () => {
    const info = { procId: 'p1', pid: 42, startedAt: F.T, meta: { agentId: F.ids.agent }, scope: 'principia-agent-p1.scope', cols: 120, rows: 40, exited: { code: null, signal: 9, oom: true, at: F.T }, out: { start: 0, end: 10 }, mark: 5, markLog: 120 }
    roundTrip(daemon.ProcInfo, info)
    roundTrip(daemon.DaemonServerMsg, { t: 'res', id: 1, ok: true, r: info })
    roundTrip(daemon.DaemonServerMsg, { t: 'res', id: 2, ok: false, e: { code: 'not_found', message: 'no proc' } })
    roundTrip(daemon.DaemonServerMsg, { t: 'ev', e: 'data', proc: 'p1', start: 10, d: 'hello' })
    roundTrip(daemon.DaemonClientMsg, { t: 'hello', proto: 2, minor: 0, client: 'principiad/2.0.0', role: 'server' })
  })

  it('LineReader splits lines and drops a line that is too long', () => {
    const got: unknown[] = []
    let tooLong = 0
    const r = new daemon.LineReader((o) => got.push(o), () => tooLong++, 32)
    r.push(daemon.encodeLine({ a: 1 }) + '{"b"')
    r.push(':2}\nnot json\n')
    expect(got).toEqual([{ a: 1 }, { b: 2 }])
    r.push('x'.repeat(40))
    expect(tooLong).toBe(1)
  })
})

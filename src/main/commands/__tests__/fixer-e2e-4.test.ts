/**
 * Fixes from QA pass 4 of feat/cli-first (CLI-FIRST.md §3.3): a tapped "trust this terminal" window covers plain
 * business writes only. Every founder-power command (pairing a phone or a terminal, keys, connections, spend limits,
 * settings, providers, Slack connect, approvals, cloud logins) still raises a card while trusted, because a borrowed
 * founder token could otherwise turn 5 minutes of trust into a 90-day phone token. (The task create, whole-card and
 * terminal wait fixes are proven in qa-e2e-4.test.ts.)
 */
import { describe, expect, it } from 'vitest'
import type { CallResult } from '../../../shared/commands/types'
import { byPath, COMMANDS, pathKey } from '../../../shared/commands/registry'
import { trustSkipsCard } from '../../../shared/commands/presence'
import { CO_A, CO_B, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)
const approvalOf = (r: CallResult) => (r as { approval: { id: string } }).approval

const FOUNDER_POWER = [
  'cloud phone set',
  'cloud phone pair-link',
  'cloud phone-link',
  'cloud phone tunnel',
  'cloud pair',
  'cloud login claude',
  'cloud login codex',
  'cloud login-link',
  'app cli-devices approve',
  'app cli-devices trust',
  'spend limits set',
  'keys set',
  'keys import-env',
  'connection connect-key',
  'slack connect',
  'app settings set',
  'app providers sign-in',
  'approval deny',
  'approval approve'
]

describe('§3.3 the trust window is an allow-list of plain business writes', () => {
  for (const key of FOUNDER_POWER) {
    it(`never covers ${key}`, () => {
      const spec = byPath(key)
      expect(spec, key).toBeTruthy()
      expect(trustSkipsCard(spec!)).toBe(false)
    })
  }
  it('covers no human-audience, founder-scope or approval command, and does cover plain business writes', () => {
    for (const s of COMMANDS) {
      if (s.audience === 'human' || s.scope === 'founder' || s.approval || s.agentApproval || s.risk !== 'write') expect(trustSkipsCard(s), pathKey(s.path)).toBe(false)
    }
    for (const key of ['task create', 'task comment', 'chat send', 'forum post']) expect(trustSkipsCard(byPath(key)!), key).toBe(true)
    for (const key of ['slack post', 'open-url']) expect(trustSkipsCard(byPath(key)!), key).toBe(false)
  })
})

d('§3.3 a trusted terminal still waits for a card on every founder-power command', () => {
  it('cloud phone set, cloud phone pair-link and spend limits set raise a card while trusted; task create runs', async () => {
    const ran: string[] = []
    const mark = (ch: string) => () => (ran.push(ch), { ok: true, link: 'https://pair.example/x' })
    const f = makeFixture({
      handlers: {
        'tasks:create': () => (ran.push('tasks:create'), { id: 'task_new' }),
        'remote:setEnabled': mark('remote:setEnabled'),
        'remote:pairLink': mark('remote:pairLink'),
        'limits:set': mark('limits:set')
      }
    })
    const device = f.tokens.mintDevice('founder terminal')
    const tok = { kind: 'socket' as const, token: device.token }
    const t = await f.layer.call({ v: 1, command: ['app', 'cli-devices', 'trust'], args: { minutes: 5 }, requestId: 'trust4-ask-01', wait: 0 }, tok)
    await f.approvals.decide(approvalOf(t).id, 'approve', 'ui')
    expect(f.layer.trustedUntil(device.id)).toBeGreaterThan(0)
    // a plain business write runs at once
    expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'ok', companyId: CO_A }, requestId: 'trust4-task-01', wait: 0 }, tok))).toBe('ok')
    // founder power: a card every time, nothing ran
    const calls: Array<[string[], Record<string, unknown>]> = [
      [['cloud', 'phone', 'set'], { on: true }],
      [['cloud', 'phone', 'pair-link'], {}],
      [['spend', 'limits', 'set'], { companyId: CO_B, spendUsdPerDay: 10000, concurrency: 50, depth: 10 }]
    ]
    let i = 0
    for (const [command, args] of calls) {
      const r = await f.layer.call({ v: 1, command, args, requestId: `trust4-power-${i++}`, wait: 0 }, tok)
      expect(code(r), command.join(' ')).toBe('waiting_for_you')
    }
    expect(ran).toEqual(['tasks:create'])
  })
})

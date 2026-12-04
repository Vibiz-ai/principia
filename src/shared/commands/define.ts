/** CLI-FIRST.md §11 shorthand: the tables in the doc read the same as the specs here. */
import type { InvokeChannel } from '../ipc'
import type { ApprovalKind, Audience, CommandSpec, Risk, Scope } from './types'

type Aud = 'A' | 'H'
type Sc = 'F' | 'G' | 'B' | 'M' | '-'
type Rk = 'R' | 'W' | `X:${ApprovalKind}`

const AUD: Record<Aud, Audience> = { A: 'agent', H: 'human' }
const SCOPE: Record<Sc, Scope> = { F: 'founder', G: 'general', B: 'business', M: 'mine', '-': 'any' }

/** Lists that page (§8.1): default 50, max 500. */
export const LIST = { defaultLimit: 50, maxLimit: 500 } as const

/**
 * cmd('task create', 'tasks:create', 'A', 'B', 'W', 'File a task', { slack: true })
 * target: a channel, or '@name' for a composite in src/main/commands/composite.
 */
export type TypedSpec<T extends string> = CommandSpec & { readonly __target?: T }
export function cmd<T extends InvokeChannel | `@${string}`>(path: string, target: T, aud: Aud, scope: Sc, risk: Rk, summary: string, extra: Partial<CommandSpec> = {}): TypedSpec<T> {
  const r: Risk = risk === 'R' ? 'read' : risk === 'W' ? 'write' : 'irreversible'
  const approval = risk.startsWith('X:') ? (risk.slice(2) as ApprovalKind) : undefined
  return {
    path: path.split(' '),
    summary,
    target: target.startsWith('@') ? { composite: target.slice(1) } : { channel: target as InvokeChannel },
    audience: AUD[aud],
    scope: SCOPE[scope],
    risk: r,
    ...(approval ? { approval } : {}),
    ...extra
  }
}

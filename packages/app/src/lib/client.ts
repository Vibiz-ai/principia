/**
 * The typed command client: `client.cmd('agent.send', {agentId, text})`. Args are checked against the registry
 * before sending and results after. Every mutating call carries an idempotency key made once per user intent (one
 * call of `cmd`), and every retry of that intent reuses it, so a flaky network never sends a message twice.
 */
import {
  getCommand,
  newId,
  PrincipiaError,
  type Approval,
  type ArgsIn,
  type CommandName,
  type ErrorCode,
  ERROR_CODES,
  type ResultOf,
} from '@principia/protocol'
import { reporter } from '@principia/link/reporter'
import { TransportError, type Transport } from './transport.ts'

export type CmdOutcome<N extends CommandName> = { status: 'ok'; result: ResultOf<N> } | { status: 'pending_approval'; approval: Approval }

export interface CmdOptions {
  /** reuse a key the caller made for this intent (e.g. kept across an app restart) */
  idempotencyKey?: string
  /** seconds to hold the call open for an approval */
  wait?: number
}

export interface ClientOptions {
  transport: Transport
  /** attempts per intent for transport failures and retryable errors (default 4) */
  attempts?: number
  sleep?: (ms: number) => Promise<void>
}

/** A fresh idempotency key for one user intent. */
export function intentKey(): string {
  return `app.${newId('request')}`
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export class PrincipiaClient {
  readonly transport: Transport
  private readonly attempts: number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(o: ClientOptions) {
    this.transport = o.transport
    this.attempts = o.attempts ?? 4
    this.sleep = o.sleep ?? defaultSleep
  }

  /** Runs a command; `pending_approval` is a normal outcome, errors throw PrincipiaError. */
  run<N extends CommandName>(name: N, args: ArgsIn<N>, opts: CmdOptions = {}): Promise<CmdOutcome<N>> {
    return reporter.watch(name, () => this.attempt(name, args, opts))
  }

  private async attempt<N extends CommandName>(name: N, args: ArgsIn<N>, opts: CmdOptions): Promise<CmdOutcome<N>> {
    const spec = getCommand(name)
    if (!spec) throw new PrincipiaError('unknown_command', `unknown command ${name}`)
    const checked = spec.args.safeParse(args)
    if (!checked.success) throw new PrincipiaError('invalid_args', checked.error.message, { details: checked.error.issues })
    const idempotencyKey = spec.mutates ? (opts.idempotencyKey ?? intentKey()) : opts.idempotencyKey
    const req = { cmd: name, args: checked.data, wait: opts.wait ?? 0, ...(idempotencyKey ? { idempotencyKey } : {}) }

    let lastError: unknown
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      if (attempt > 0) await this.sleep(Math.min(8000, 500 * 2 ** (attempt - 1)))
      let res
      try {
        res = await this.transport.call(req)
      } catch (e) {
        if (e instanceof TransportError) {
          lastError = new PrincipiaError('unavailable', e.message)
          continue
        }
        throw e
      }
      if (res.status === 'ok') return { status: 'ok', result: spec.result.parse(res.result) as ResultOf<N> }
      if (res.status === 'pending_approval') return { status: 'pending_approval', approval: res.approval }
      const err = PrincipiaError.from(res.error)
      if (!ERROR_CODES[err.code as ErrorCode]?.retry) throw err
      lastError = err
    }
    throw lastError
  }

  /** Runs a command that must finish now (no approval expected for the owner). */
  async cmd<N extends CommandName>(name: N, args: ArgsIn<N>, opts: CmdOptions = {}): Promise<ResultOf<N>> {
    const out = await this.run(name, args, opts)
    if (out.status === 'pending_approval') {
      throw new PrincipiaError('conflict', `${name} is waiting for approval ${out.approval.id}`, { details: out.approval })
    }
    return out.result
  }
}

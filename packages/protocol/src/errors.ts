/**
 * Error codes. Every failure that crosses a boundary (HTTP envelope, WS, CLI exit, relay, daemon socket) carries one
 * of these. Messages are for people; codes are for code. Clients must treat an unknown code as `internal`.
 */
import { z } from 'zod'

export const ERROR_CODES = {
  /** the request is not a valid envelope (bad JSON, missing cmd) */
  bad_request: { http: 400, retry: false },
  /** no command by that name */
  unknown_command: { http: 404, retry: false },
  /** args failed the command's schema; `details` holds the issues */
  invalid_args: { http: 422, retry: false },
  /** no or bad credentials (device token, agent token, share token) */
  unauthorized: { http: 401, retry: false },
  /** authenticated, but this caller may not run this command (scope, contact policy, sandbox) */
  forbidden: { http: 403, retry: false },
  /** the caller's device, contact, share or invite was revoked */
  revoked: { http: 403, retry: false },
  not_found: { http: 404, retry: false },
  /** the entity is not in a state that allows this (stop a done agent, decide a decided approval) */
  conflict: { http: 409, retry: false },
  /** the idempotency key was used before with different args */
  idempotency_conflict: { http: 409, retry: false },
  /** a call with this idempotency key is still running; retry later to get its result */
  in_progress: { http: 409, retry: true },
  rate_limited: { http: 429, retry: true },
  /** an approval was needed and the owner denied it */
  approval_denied: { http: 403, retry: false },
  /** an approval was needed and nobody decided in time */
  approval_expired: { http: 408, retry: false },
  /** a risky approval was decided without a valid presence proof */
  presence_required: { http: 403, retry: false },
  /** an agent limit (wall time, budget, memory) refused the call */
  limit_exceeded: { http: 429, retry: false },
  /** the run queue is paused (login expired, usage limit, by hand); the call was refused or queued */
  paused: { http: 503, retry: true },
  /** the session daemon or another dependency is not reachable */
  unavailable: { http: 503, retry: true },
  /** a wait ran out (agent.wait returns timedOut instead; this is for transport timeouts) */
  timeout: { http: 504, retry: true },
  /** client and server protocol majors differ */
  version_mismatch: { http: 426, retry: false },
  /** the request or answer is over the size cap */
  too_large: { http: 413, retry: false },
  /** a sandboxed agent tried to reach outside its shared worktree */
  sandbox_violation: { http: 403, retry: false },
  /** a signature or MAC did not verify (relay frames, peer envelopes, presence proofs) */
  bad_signature: { http: 401, retry: false },
  internal: { http: 500, retry: true },
} as const satisfies Record<string, { http: number; retry: boolean }>

export type ErrorCode = keyof typeof ERROR_CODES
export const ErrorCode = z.enum(Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]])

export const ErrorShape = z.object({
  code: ErrorCode,
  message: z.string(),
  /** what to do about it, one line */
  hint: z.string().optional(),
  /** invalid_args: the zod issues; others: small structured context */
  details: z.unknown().optional(),
})
export type ErrorShape = z.infer<typeof ErrorShape>

/** Thrown by handlers and clients; serialized as ErrorShape. */
export class PrincipiaError extends Error {
  readonly code: ErrorCode
  readonly hint: string | undefined
  readonly details: unknown
  constructor(code: ErrorCode, message: string, opts: { hint?: string; details?: unknown } = {}) {
    super(message)
    this.name = 'PrincipiaError'
    this.code = code
    this.hint = opts.hint
    this.details = opts.details
  }
  toJSON(): ErrorShape {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
  static from(e: unknown): PrincipiaError {
    if (e instanceof PrincipiaError) return e
    const parsed = ErrorShape.safeParse(e)
    if (parsed.success) return new PrincipiaError(parsed.data.code, parsed.data.message, parsed.data)
    return new PrincipiaError('internal', e instanceof Error ? e.message : String(e))
  }
}

export const httpStatusOf = (code: ErrorCode): number => ERROR_CODES[code].http
export const isRetryable = (code: ErrorCode): boolean => ERROR_CODES[code].retry

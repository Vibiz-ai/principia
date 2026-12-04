/**
 * CLI-FIRST.md §1 rule 4, §10: the principia-forum server's tools as commands (shared/commands/seatTools.ts). Dispatch
 * has checked audience, scope, idempotency, rate and the §8.2 limits; this runs the one implementation
 * (ForumAgentApi) as the Forum seat of the calling step: the seat comes from the step (its Forum token), never from
 * the request. The answer is the tool's own compact text.
 */
import { HiveError } from '../../../shared/errors'
import { pathKey } from '../../../shared/commands/registry'
import { FORUM_TOOL_COMMANDS, FORUM_TOOL_COMPOSITE, forumToolOf } from '../../../shared/commands/seatTools'
import type { Composite } from '../dispatch'

/** What the composite needs from the Forum service. */
export interface SeatHost {
  /** the Forum seat a step holds (its token's caller); null: that step has no seat */
  seatOfStep(stepId: string): unknown | null
  /** runs one Forum tool as that seat; a refusal throws `{ refusal: true, message }` */
  callTool(seat: unknown, tool: string, args: unknown, signal?: AbortSignal): Promise<string>
}

/** A Forum refusal (the one line the agent sees), told apart from a fault. */
export class SeatRefusal extends Error {}

export function makeSeatComposites(get: () => SeatHost | null): Record<string, Composite> {
  return {
    [FORUM_TOOL_COMPOSITE]: async (args, ctx) => {
      const tool = forumToolOf(ctx.spec.path)
      if (!tool || !FORUM_TOOL_COMMANDS[tool]) throw new HiveError('unknown_command', `${pathKey(ctx.spec.path)} is not a Forum tool`)
      const host = get()
      if (!host) throw new HiveError('not_implemented', 'The Forum is not available in this Principia')
      const stepId = 'stepId' in ctx.caller ? (ctx.caller.stepId ?? null) : null
      const seat = stepId ? host.seatOfStep(stepId) : null
      if (!seat) throw new HiveError('forbidden', 'Forum seat tools run inside an agent step that holds a Forum seat. Use principia forum post / forum read in a chat.')
      try {
        return { text: await host.callTool(seat, tool, args, ctx.signal) }
      } catch (e) {
        if (e instanceof SeatRefusal) throw new HiveError('bad_request', e.message)
        throw e
      }
    }
  }
}

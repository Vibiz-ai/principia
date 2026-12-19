/**
 * Parts principiad calls but does not implement here:
 *  - the v1 importer (@principia/importer: `plan`, `disableV1Schedule`), docs/V2.md §8
 *  - People (invites, contacts, peer messages through relay mailboxes, shares and guest tokens, push via the relay)
 * Each is injected at startup. Without one, its commands answer `unavailable` (never a fake success).
 */
import type { AgentCli, ArgsOf, CommandName, ImportPlan, ResultOf, Routine, RoutineTrigger, Share } from '@principia/protocol'
import type { Caller } from './auth.ts'

/** What principiad's own routine store offers a move (the importer's MovePorts minus the v1 step). */
export interface ImportMovePorts {
  findImported(v1ScheduleId: string): Promise<Routine | null>
  createRoutine(input: Omit<ArgsOf<'routine.create'>, 'importedFrom' | 'lastRunAt'> & { importedFrom: { v1ScheduleId: string; importedAt: string }; lastRunAt: string | null }): Promise<Routine>
  setRoutineEnabled(routineId: string, enabled: boolean): Promise<Routine>
}

/**
 * The v1 importer (@principia/importer, wired in importer.ts). `move` is the importer's moveRoutine with the v1 step
 * (v1's own CLI on the machine where v1 and hive.db live) filled in; it creates + enables the routine here and
 * disables it in v1 in one operation, undoing the v2 side when v1 cannot be disabled.
 */
export interface ImporterApi {
  plan(hiveDbPath: string): Promise<ImportPlan> | ImportPlan
  move(
    req: { hiveDbPath: string; v1ScheduleId: string; projectId: string; overrides?: { prompt?: string; trigger?: RoutineTrigger; cli?: AgentCli; model?: string } },
    ports: ImportMovePorts,
  ): Promise<{ routine: Routine; v1Disabled: true }>
}

export type PeopleCommand =
  | 'invite.create'
  | 'invite.accept'
  | 'contact.list'
  | 'contact.get'
  | 'contact.update'
  | 'contact.revoke'
  | 'peer.send'
  | 'peer.list'
  | 'share.create'
  | 'share.list'
  | 'share.revoke'
  | 'push.register'

export type PeopleHandlers = { [N in PeopleCommand]: (args: ArgsOf<N>, caller: Caller) => Promise<ResultOf<N>> }

export interface PeopleApi {
  handlers: PeopleHandlers
  /** a guest's share by its token: the share, 'revoked', or null */
  shareByToken(token: string): Share | 'revoked' | null
  /** guests reaching a share through the relay tunnel (protocol GUEST_KEY_SALT) */
  guestRelays?: GuestRelays
  /** read the relay mailbox (called on every tick) */
  poll?(): Promise<void>
  /** the module itself (tests, diagnostics) */
  people?: unknown
}

/** The shares a guest may reach through the relay, by their routing id (a device-shaped id in the link). */
export interface GuestRelays {
  /** live shares made with a relay link: routing id and the guest's static box public key */
  list(): Array<{ guestId: string; boxPublicKey: string }>
  /** the live share behind a routing id; throws unauthorized (unknown, expired) or revoked */
  get(guestId: string): { share: Share; boxPublicKey: string }
}

export const PEOPLE_COMMANDS: readonly PeopleCommand[] = [
  'invite.create',
  'invite.accept',
  'contact.list',
  'contact.get',
  'contact.update',
  'contact.revoke',
  'peer.send',
  'peer.list',
  'share.create',
  'share.list',
  'share.revoke',
  'push.register',
] satisfies readonly CommandName[]

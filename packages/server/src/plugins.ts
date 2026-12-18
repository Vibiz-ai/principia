/**
 * Parts principiad calls but does not implement here:
 *  - the v1 importer (@principia/importer: `plan`, `disableV1Schedule`), docs/V2.md §8
 *  - People (invites, contacts, peer messages through relay mailboxes, shares and guest tokens, push via the relay)
 * Each is injected at startup. Without one, its commands answer `unavailable` (never a fake success).
 */
import type { ArgsOf, CommandName, ImportPlan, ResultOf, Share } from '@principia/protocol'
import type { Caller } from './auth.ts'

export interface ImporterApi {
  plan(hiveDbPath: string): Promise<ImportPlan> | ImportPlan
  /** the importer's only write to v1: disable one schedule */
  disableV1Schedule(hiveDbPath: string, v1ScheduleId: string): Promise<void> | void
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

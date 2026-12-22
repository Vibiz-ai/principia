/**
 * The people part of principiad's handler table. principiad spreads it into its `Handlers<Ctx>` object; the type
 * makes sure every people command is covered. `agentIdOf(ctx)` tells peer.send which agent asked (null for the owner).
 */
import type { Handlers } from '@principia/protocol'
import type { People } from './people.ts'

export const PEOPLE_COMMANDS = [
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
] as const
export type PeopleCommand = (typeof PEOPLE_COMMANDS)[number]

export function peopleHandlers<Ctx>(people: People, agentIdOf: (ctx: Ctx) => string | null): Pick<Handlers<Ctx>, PeopleCommand> {
  return {
    'invite.create': (a) => people.inviteCreate(a),
    'invite.accept': (a) => people.inviteAccept(a),
    'contact.list': (a) => people.contactList(a),
    'contact.get': (a) => people.contactGet(a),
    'contact.update': (a) => people.contactUpdate(a),
    'contact.revoke': (a) => people.contactRevoke(a),
    'peer.send': (a, ctx) => people.peerSend(a, { agentId: agentIdOf(ctx) }),
    'peer.list': (a) => people.peerList(a),
    'share.create': (a) => people.shareCreate(a),
    'share.list': (a) => people.shareList(a),
    'share.revoke': (a) => people.shareRevoke(a),
  }
}

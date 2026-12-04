/**
 * CLI-FIRST.md §3.3: the socket peer check. The kernel says which process is on the other end of a connection
 * (LOCAL_PEERPID through native/peercred); a session token works only from inside its owner's process tree, and the
 * founder's CLI token never from inside any Principia session. Without the addon the check is "unavailable": tokens
 * still work (dev builds), `status` says so.
 */
import { HiveError } from '../../shared/errors'
import type { PeerCheck } from './dispatch'
import type { TokenInfo } from './tokens'

/** pid + uid of a connected unix socket's peer. */
export interface PeerCred {
  peer(fd: number): { pid: number; uid: number } | null
}

/** The process trees Principia owns (the reaper). */
export interface ProcessTrees {
  /** is `pid` in the tree of this owner (s_… / st_…) */
  belongsTo(ownerId: string, pid: number): Promise<boolean>
  /** is `pid` in the tree of any live owner */
  underAnyOwner(pid: number): Promise<boolean>
  /** outside every tree, but still a session's (its terminal, or detached with none): why, or null. Optional. */
  escapedOwner?(pid: number): Promise<string | null>
}

export type PeerStatus = 'ok' | 'unavailable'

export function makePeerCheck(trees: ProcessTrees, o: { uid?: number; log?: { warn(m: string, meta?: Record<string, unknown>): void } } = {}): PeerCheck {
  return async (token: TokenInfo, peerPid: number | null | undefined) => {
    if (peerPid === undefined) return // the transport cannot tell (addon missing): unavailable, not refused
    if (peerPid === null || peerPid <= 0) throw new HiveError('peer_refused', 'Could not tell which process is calling')
    if (token.ownerId) {
      if (!(await trees.belongsTo(token.ownerId, peerPid))) {
        o.log?.warn('commands: token used outside its session', { tokenId: token.id, peerPid })
        throw new HiveError('peer_refused', 'This token works only inside the session it was given to')
      }
      return
    }
    // a token with no owner is the founder's own terminal: never from inside a Principia session
    if (await trees.underAnyOwner(peerPid)) throw new HiveError('peer_refused', 'The founder\'s token does not work inside a Principia session')
    const why = trees.escapedOwner ? await trees.escapedOwner(peerPid) : null
    if (why) {
      o.log?.warn('commands: founder token refused from an escaped process', { peerPid, why })
      throw new HiveError('peer_refused', `The founder's token does not work here: ${why}. Run it from your own terminal.`)
    }
  }
}

/** Loads native/peercred if it was built; null otherwise. */
export function loadPeerCred(paths: string[]): PeerCred | null {
  for (const p of paths) {
    try {
      const m = require(p) as { peer?: (fd: number) => { pid: number; uid: number } | null }
      if (typeof m.peer === 'function') return { peer: (fd) => m.peer!(fd) }
    } catch {
      /* next */
    }
  }
  return null
}

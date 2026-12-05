/**
 * CLI-FIRST.md §13.3: where a session's processes run. Two hosts behind one interface:
 *   - in-app: node-pty and child_process inside Principia's own process (they end with it);
 *   - daemon: the session daemon (src/daemon) holds them, so they survive a quit, a crash or an update.
 * SessionManager and the chat hub spawn through a ProcessHost and get the same PtyLike / ChildLike either way. Settings
 * `sessionHost` picks the host for new sessions (default 'daemon'); cloud and Codex chats stay in-app (their process is
 * not a local CLI the daemon could hold, or their state cannot be rebuilt from a replay yet).
 */
import type { Id } from '../../shared/types'
import type { PtyLike } from '../sessions'
import { defaultChildSpawn, type ChildLike } from '../chat/streamProc'

export type HostKind = 'in-app' | 'daemon'

/** What a process is to its session (kept by the daemon, read back on reattach). */
export interface ProcTag {
  sessionId: Id
  /** 'pty': a session's terminal; 'term': a chat's terminal; 'chat': a chat's stream-json CLI */
  role: 'pty' | 'term' | 'chat'
}

export type PtyOpts = { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }
export type ChildOpts = { cwd: string; env: Record<string, string> }

export interface ProcessHost {
  readonly kind: HostKind
  spawnPty(file: string, args: string[], opts: PtyOpts, tag: ProcTag): PtyLike
  spawnChild(file: string, args: string[], opts: ChildOpts, tag: ProcTag): ChildLike
}

/** Which host ran a process: a daemon-held one says so (SessionManager keeps it at quit). */
export function hostOf(p: unknown): HostKind {
  if (!p || typeof p !== 'object') return 'in-app'
  const o = p as { hosted?: unknown; processHost?: unknown }
  return o.hosted === 'daemon' || o.processHost === 'daemon' ? 'daemon' : 'in-app'
}

export class InAppHost implements ProcessHost {
  readonly kind = 'in-app' as const
  constructor(
    private pty: (file: string, args: string[], opts: PtyOpts) => PtyLike,
    private child: (file: string, args: string[], opts: ChildOpts) => ChildLike = defaultChildSpawn
  ) {}
  spawnPty(file: string, args: string[], opts: PtyOpts): PtyLike {
    return this.pty(file, args, opts)
  }
  spawnChild(file: string, args: string[], opts: ChildOpts): ChildLike {
    return this.child(file, args, opts)
  }
}

/** What a chat's icon says, the same on every client: it works, it needs your reply, it is done, it failed. */
import type { Agent, InboxItem } from '@principia/protocol'
import { isIdleNotice } from './live.ts'

export type ChatStatus = 'working' | 'reply' | 'done' | 'failed' | 'stopped'

export function chatStatus(a: Pick<Agent, 'state'> & Partial<Pick<Agent, 'stateReason' | 'stateDetail' | 'subagentsRunning'>>): ChatStatus {
  switch (a.state) {
    case 'busy':
    case 'compacting':
      return 'working'
    case 'needs_permission':
      return 'reply'
    // its turn is over: it asked something, its subagents go on, or it is simply done
    case 'needs_input':
    case 'idle':
      if (a.stateDetail?.trim() && !isIdleNotice(a.stateDetail)) return 'reply'
      return (a.subagentsRunning ?? 0) > 0 ? 'working' : 'done'
    case 'done':
      return 'done'
    case 'failed':
    case 'interrupted':
      return a.stateReason === 'stopped' ? 'stopped' : 'failed'
  }
}

export const STATUS_LABEL: Record<ChatStatus, string> = { working: 'Working', reply: 'Needs your reply', done: 'Done', failed: 'Failed', stopped: 'Stopped' }

/** The only strong colours in the app: they are what you look for in a long list. */
export const STATUS_COLOR: Record<ChatStatus, string> = { working: '#EDBE3F', reply: '#F58A3C', done: '#4CC38A', failed: '#F0717D', stopped: '#6C777B' }

/** News that a chat finished its turn: nothing to answer, its green check says it. */
export const isFinishedNews = (i: Pick<InboxItem, 'kind' | 'body'>): boolean => i.kind === 'done' || (i.kind === 'needs_input' && (!i.body.trim() || isIdleNotice(i.body)))

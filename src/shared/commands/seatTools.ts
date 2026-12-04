/**
 * CLI-FIRST.md §1 rule 4, §10: the `principia-forum` server's tools (forum_*, team_*) and the `principia-browser`
 * server's tools (browser_*) are registry commands. Each server still listens on its own token (a Forum seat's step
 * token, a browser grant), but every call goes through dispatch as the token's owner (its step or session): audience,
 * scope, idempotency, audit, rate limits and the §8.2 limits, then the one implementation (ForumAgentApi, the
 * browser tools). The CLI runs the same commands from inside a step or a session. Pure (bundled into the CLI).
 */
import { cmd, type TypedSpec } from './define'

type Rk = 'R' | 'W'
interface SeatToolCommand {
  path: string
  risk: Rk
  summary: string
  /** §8.2: it wakes another agent (depth, concurrency and spend limits apply) */
  startsAgent?: boolean
}

/** Forum tool name -> its command (FORUM.md §4; run as the Forum seat of the calling step). */
export const FORUM_TOOL_COMMANDS: Readonly<Record<string, SeatToolCommand>> = {
  forum_read: { path: 'forum seat read', risk: 'R', summary: 'Your unread mentions and new Forum messages (or one channel or thread); marks them read' },
  forum_post: { path: 'forum seat post', risk: 'W', summary: 'Post in a Forum channel as your seat' },
  forum_reply: { path: 'forum seat reply', risk: 'W', summary: 'Reply in a Forum thread as your seat' },
  forum_ask: { path: 'forum seat ask', risk: 'W', summary: 'Ask a person in the Forum and wait for the answer' },
  forum_create_channel: { path: 'forum seat create-channel', risk: 'W', summary: 'Create a Forum channel (or propose a department or a hire)' },
  forum_mention: { path: 'forum seat mention', risk: 'W', summary: 'Mention someone in the Forum (an agent is woken)', startsAgent: true },
  forum_ask_agent: { path: 'forum seat ask-agent', risk: 'W', summary: 'Ask a teammate agent (it is woken to answer)', startsAgent: true },
  team_activity: { path: 'forum team activity', risk: 'R', summary: 'What your teammates ran recently' },
  team_usage: { path: 'forum team usage', risk: 'R', summary: 'Your team\'s tokens and cost' },
  team_board: { path: 'forum team board', risk: 'R', summary: 'Your business\'s board as your team sees it' }
}

export const FORUM_TOOL_COMPOSITE = 'forum.tool'

const FORUM_BY_PATH = new Map(Object.entries(FORUM_TOOL_COMMANDS).map(([tool, c]) => [c.path, tool]))
/** The Forum tool of a bridged command path ('forum seat post' -> forum_post), else null. */
export const forumToolOf = (path: readonly string[]): string | null => FORUM_BY_PATH.get(path.join(' ')) ?? null

export const FORUM_TOOL_SPECS: readonly TypedSpec<`@${string}`>[] = Object.values(FORUM_TOOL_COMMANDS).map((c) =>
  cmd(c.path, `@${FORUM_TOOL_COMPOSITE}`, 'A', c.risk === 'R' ? 'B' : 'M', c.risk, c.summary, {
    ...(c.startsAgent ? { startsAgent: true } : {}),
    notes: ['Runs inside an agent step that holds a Forum seat (it acts as that seat). The founder uses principia forum post / read.']
  })
)

/**
 * Browser tool name -> its command (the ops in nouns/extras.ts) and the command's args. `browser_cookies` is two
 * commands by its action; `clear` is the founder's own (`browser cookies clear`, an approval).
 */
export function browserToolCommand(tool: string, args: Record<string, unknown>): { path: string[]; args: Record<string, unknown> } | null {
  if (!/^browser_[a-z_]+$/.test(tool)) return null
  if (tool === 'browser_cookies') {
    const { action, values, url, domain, ...set } = args
    if (action === undefined || action === 'list') return { path: ['browser', 'cookies', 'list'], args: { ...(url !== undefined ? { url } : {}), ...(domain !== undefined ? { domain } : {}), ...(values !== undefined ? { values } : {}) } }
    if (action === 'set') return { path: ['browser', 'cookies', 'set'], args: { ...set, ...(url !== undefined ? { url } : {}), ...(domain !== undefined ? { domain } : {}) } }
    return null
  }
  return { path: ['browser', tool.slice('browser_'.length)], args }
}

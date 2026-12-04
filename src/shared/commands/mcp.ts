/**
 * CLI-FIRST.md §10: MCP tools generated from the registry. Every command an agent may run is a tool named
 * `principia_<noun>_<verb>`; the tool names agents already know (hq_*, principia_repos, connections_list, …) stay as
 * aliases that map their arguments onto a registry command, so the logic has one copy. Pure (bundled into the CLI).
 */
import type { CallResult } from './types'

/** ['worktree','pr','create'] -> principia_worktree_pr_create */
export const mcpToolName = (path: readonly string[]): string => `principia_${path.join('_').replace(/-/g, '_')}`.slice(0, 64)

type Args = Record<string, unknown>
export interface McpAlias {
  /** the registry command it runs */
  command: string
  /** the tool's arguments -> the command's */
  args(a: Args): Args
  /** the command's result -> what the tool answered before */
  result?(r: unknown): unknown
  description: string
  inputSchema: Record<string, unknown>
  readOnly?: boolean
}

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false })
const s = (description: string): Record<string, unknown> => ({ type: 'string', description })
const rec = (r: unknown): Record<string, unknown> => (r && typeof r === 'object' ? (r as Record<string, unknown>) : {})

export const MCP_ALIASES: Record<string, McpAlias> = {
  hq_overview: {
    command: 'business headlines',
    args: () => ({}),
    description: 'Every business at a glance: what it is about, its agents (name, role) and projects, what is working, what needs a decision from the founder.',
    inputSchema: obj({}),
    readOnly: true
  },
  hq_start_chat: {
    command: 'business ask',
    args: (a) => ({ business: a.company, prompt: a.prompt, ...(a.agent ? { agent: a.agent } : {}), ...(a.project ? { project: a.project } : {}), ...(a.in_cloud === true ? { cloud: true } : {}) }),
    description: 'Starts a chat inside one business with this prompt and returns its session_id: an agent\'s own chat (`agent`), or a Claude chat, in one of its projects (`project`).',
    inputSchema: obj({ company: s('The business, by name or id'), prompt: s('What to do, in full'), agent: s('The agent who should do it'), project: s('A Claude chat only: the project'), in_cloud: { type: 'boolean' } }, ['company', 'prompt'])
  },
  hq_chat_result: {
    command: 'chat result',
    args: (a) => ({ id: a.session_id, ...(typeof a.wait_s === 'number' ? { waitS: a.wait_s } : {}) }),
    result: (r) => {
      const x = rec(r)
      return { session_id: x.sessionId, company: x.companyId, status: x.status, answer: x.answer ?? null, note: x.note }
    },
    description: 'How a chat is doing, and its latest answer. Status: working, needs_you or done.',
    inputSchema: obj({ session_id: s('The chat'), wait_s: { type: 'number', minimum: 0, maximum: 600 } }, ['session_id']),
    readOnly: true
  },
  hq_create_company: {
    command: 'business setup',
    args: (a) => ({ name: a.name, brief: a.brief, ...(a.website ? { website: a.website } : {}) }),
    description: 'Creates a new company and sets it all up: departments, agents and first tasks. Only when the founder asked for it.',
    inputSchema: obj({ name: s('The company name'), brief: s('What it is, for whom, first goals'), website: s('Its website') }, ['name', 'brief'])
  },
  principia_repos: {
    command: 'project list',
    args: () => ({}),
    description: 'Projects (repositories) you may work in.',
    inputSchema: obj({ query: s('Optional substring (ignored: filter the list yourself)') }),
    readOnly: true
  },
  hive_repos_list: {
    command: 'project list',
    args: () => ({}),
    description: 'Projects (repositories) you may work in.',
    inputSchema: obj({}),
    readOnly: true
  },
  connections_list: {
    command: 'connection list',
    args: () => ({}),
    description: 'The connections (services) of your business and where to connect a missing one.',
    inputSchema: obj({}),
    readOnly: true
  },
  hive_workflow_list: {
    command: 'workflow list',
    args: () => ({}),
    description: 'Saved workflows.',
    inputSchema: obj({ query: s('ignored'), limit: { type: 'integer' } }),
    readOnly: true
  }
}

/** A command's answer as the alias tool's result, or an error to throw (the old tools threw a message). */
export function aliasOutcome(alias: McpAlias, r: CallResult): { ok: true; value: unknown } | { ok: false; message: string } {
  if (!r.ok) return { ok: false, message: r.error.hint ? `${r.error.message} (${r.error.hint})` : r.error.message }
  if (r.status === 'waiting_for_you') return { ok: true, value: { status: 'waiting_for_you', approval: r.approval, note: 'The founder must approve this in Principia first.' } }
  if (r.status === 'in_progress') return { ok: true, value: { status: 'in_progress' } }
  return { ok: true, value: alias.result ? alias.result(r.result) : r.result }
}

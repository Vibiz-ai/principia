/** CLI-FIRST.md §11 search. */
import { cmd, LIST } from '../define'

export const SEARCH = [
  // `search <q>`: every search below the caller may run, merged into one paged list (each row says its source)
  cmd('search', '@search.all', 'A', 'B', 'R', 'Search chats, tasks, the Forum, Slack and memory at once (what you may search)', {
    list: LIST,
    general: true,
    positional: ['query'],
    flags: [{ name: 'query', type: 'string', required: true, description: 'Words to find' }],
    examples: ['principia search "refund policy" --business Acme --json'],
    notes: ['Each row has its `source` (chats, tasks, forum, slack, memory). A source you may not search, or that is off, is left out and named in the answer\'s `skipped`.']
  }),
  cmd('search chats', 'history:search', 'A', 'B', 'R', 'Search inside chats (Claude and Codex sessions)', { list: LIST, general: true, positional: ['query'] }),
  cmd('search tasks', '@search.tasks', 'A', 'B', 'R', 'Search task titles and briefs', {
    list: LIST,
    general: true,
    positional: ['query'],
    flags: [
      { name: 'query', type: 'string', required: true, description: 'Words to find' },
      { name: 'status', type: 'string', description: 'Only tasks in this status' }
    ]
  }),
  cmd('search forum', 'forum:search', 'A', 'B', 'R', 'Search the Forum', { list: LIST, positional: ['query'] }),
  cmd('search slack', 'slack:search', 'A', 'B', 'R', 'Search Slack', { list: LIST, positional: ['query'] }),
  cmd('search memory', 'memory:search', 'A', 'B', 'R', 'Search memory', { list: LIST, positional: ['query'] })
]

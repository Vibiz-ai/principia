/** CLI-FIRST.md §11 search. */
import { cmd, LIST } from '../define'

export const SEARCH = [
  cmd('search chats', 'history:search', 'A', 'B', 'R', 'Search inside chats', { list: LIST, general: true }),
  cmd('search tasks', '@search.tasks', 'A', 'B', 'R', 'Search task titles and briefs', {
    list: LIST,
    general: true,
    positional: ['query'],
    flags: [
      { name: 'query', type: 'string', required: true, description: 'Words to find' },
      { name: 'status', type: 'string', description: 'Only tasks in this status' }
    ]
  }),
  cmd('search forum', 'forum:search', 'A', 'B', 'R', 'Search the Forum', { list: LIST }),
  cmd('search slack', 'slack:search', 'A', 'B', 'R', 'Search Slack', { list: LIST }),
  cmd('search memory', 'memory:search', 'A', 'B', 'R', 'Search memory', { list: LIST })
]

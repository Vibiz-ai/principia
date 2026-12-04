/** CLI-FIRST.md §11 spend (usage:*). */
import { cmd } from '../define'

export const SPEND = [
  cmd('spend summary', 'usage:summary', 'A', 'B', 'R', 'What agents spent (--range 7d|30d|90d|week|month; default 7d)', {
    general: true,
    // --range is optional: the last 7 days when none is named
    expand: (a) => (a.range === undefined || a.range === null || a.range === '' ? { ...a, range: '7d' } : a),
    examples: ['principia spend summary', 'principia spend summary --range 30d --json']
  }),
  cmd('spend tokens', 'usage:tokens', 'A', 'B', 'R', 'Tokens used'),
  cmd('spend limits show', '@spend.limits', 'A', 'B', 'R', 'Depth, concurrency and spend limits for agents starting agents'),
  cmd('spend limits set', '@spend.limits.set', 'H', 'F', 'W', 'Change the limits for agents starting agents (all businesses, or one with --business)', {
    flags: [
      { name: 'depth', type: 'number', description: 'How many levels deep agent-started work may go (1-10)' },
      { name: 'concurrency', type: 'number', description: 'Live agent-started chats and runs in one business (1-50)' },
      { name: 'spendUsdPerDay', type: 'number', description: 'Dollars agent-started work in one business may use per UTC day (0-10000)' },
      { name: 'reset', type: 'boolean', description: 'Drop this business\'s own limits (it uses the defaults again)' }
    ],
    undo: 'spend limits set',
    examples: ['principia spend limits set --spend-usd-per-day 40 --business Acme', 'principia spend limits set --concurrency 6']
  }),
  cmd('spend disk', 'usage:disk', 'H', 'F', 'R', 'Disk used by Principia'),
  cmd('spend cleanup list', 'usage:cleanupList', 'H', 'F', 'R', 'What can be cleaned up'),
  cmd('spend cleanup run', 'usage:cleanup', 'H', 'F', 'X:delete', 'Clean up')
]

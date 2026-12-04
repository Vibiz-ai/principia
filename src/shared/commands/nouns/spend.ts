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
  cmd('spend disk', 'usage:disk', 'H', 'F', 'R', 'Disk used by Principia'),
  cmd('spend cleanup list', 'usage:cleanupList', 'H', 'F', 'R', 'What can be cleaned up'),
  cmd('spend cleanup run', 'usage:cleanup', 'H', 'F', 'X:delete', 'Clean up')
]

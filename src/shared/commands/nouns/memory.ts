/** CLI-FIRST.md §11 memory (memory:*). General has no memory commands (§4). */
import { cmd, LIST } from '../define'

export const MEMORY = [
  cmd('memory overview', 'memory:overview', 'A', 'B', 'R', 'What the business remembers'),
  cmd('memory graph', 'memory:graph', 'A', 'B', 'R', 'The memory graph'),
  cmd('memory entity', 'memory:entity', 'A', 'B', 'R', 'One remembered thing'),
  cmd('memory facts', 'memory:facts', 'A', 'B', 'R', 'Remembered facts', { list: LIST }),
  cmd('memory links', 'memory:links', 'A', 'B', 'R', 'Links between remembered things'),
  // read for `list`; accepting, rejecting or editing what memory keeps is the founder's (suggestNow is a write)
  cmd('memory proposals', 'memory:proposals', 'A', 'B', 'R', 'Proposed memory changes', { ops: { key: 'op', read: ['list'], founder: ['accept', 'reject', 'edit'] } }),
  // read for status / aiSettings; moving the vault, migrating every business and opening Finder or Obsidian on the
  // founder's screen are the founder's; the AI opt-in and daily cap is spend (a money approval)
  cmd('memory vault', 'memory:vault', 'A', 'B', 'R', 'The memory vault', {
    ops: { key: 'op', read: ['status', 'aiSettings'], founder: ['setPath', 'migrate', 'openInObsidian', 'reveal'], agentApproval: { setAi: 'money' } }
  }),
  cmd('memory note', 'memory:note', 'A', 'B', 'W', 'Write a note to memory'),
  cmd('memory mutate', 'memory:mutate', 'A', 'B', 'W', 'Change memory'),
  cmd('memory revert-run', 'memory:revertRun', 'H', 'F', 'W', 'Undo what one run wrote to memory'),
  cmd('memory delete', 'memory:delete', 'H', 'F', 'X:delete', 'Delete from memory'),
  cmd('memory grants', 'memory:grants', 'H', 'F', 'R', 'Who may read and write memory'),
  cmd('memory pause', 'memory:setPaused', 'H', 'F', 'W', 'Pause memory writes', { undo: 'memory pause' }),
  cmd('memory export', 'memory:export', 'H', 'F', 'R', 'Export memory')
]

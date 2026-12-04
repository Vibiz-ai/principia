/** CLI-FIRST.md §11 ask (asks:*, approvals, chatCompany:*, orchestrator:*). */
import { cmd, LIST } from '../define'

export const ASK = [
  cmd('ask list', 'asks:list', 'A', 'M', 'R', 'What agents are asking (yours, or what you started)', { list: LIST, general: true, listMine: 'owner' }),
  cmd('ask answer', 'asks:answer', 'H', 'F', 'W', 'Answer an ask (never an agent)'),
  cmd('approval list', '@approval.list', 'A', 'M', 'R', 'Approvals waiting for the founder', { list: LIST, general: true }),
  cmd('approval show', '@approval.show', 'A', 'M', 'R', 'One approval and its outcome', { positional: ['id'] }),
  cmd('approval approve', '@approval.approve', 'H', 'F', 'W', 'Approve a waiting command (it runs once)', { positional: ['id'] }),
  cmd('approval deny', '@approval.deny', 'H', 'F', 'W', 'Deny a waiting command', { positional: ['id'] }),
  cmd('proposal list', 'chatCompany:list', 'A', 'B', 'R', 'Chats proposed to become businesses'),
  cmd('proposal decide', 'chatCompany:decide', 'H', 'F', 'W', 'Decide a proposal'),
  cmd('suggestion list', 'orchestrator:suggestions', 'A', 'B', 'R', 'Principia\'s open suggestions', { list: LIST }),
  cmd('suggestion decisions', 'orchestrator:decisions', 'A', 'B', 'R', 'Decided suggestions', { list: LIST }),
  cmd('suggestion for-run', 'orchestrator:forRun', 'A', 'B', 'R', 'Suggestions for a run'),
  cmd('suggestion decide', 'orchestrator:decideSuggestion', 'H', 'F', 'W', 'Decide a suggestion')
]

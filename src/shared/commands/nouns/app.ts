/** CLI-FIRST.md §11 app and meta (app:*, settings:*, providers:*, updates:*, linear:status, CLI-only). */
import { cmd } from '../define'

export const APP = [
  cmd('status', 'app:status', 'A', '-', 'R', 'Is Principia running, and how'),
  cmd('app info', 'app:info', 'A', '-', 'R', 'Version and paths'),
  cmd('app settings get', 'settings:get', 'H', 'F', 'R', 'Settings'),
  cmd('app settings set', 'settings:update', 'H', 'F', 'W', 'Change settings', { undo: 'app settings set' }),
  cmd('app providers', 'providers:list', 'A', '-', 'R', 'Agent CLIs installed (Claude, Codex, …)'),
  cmd('app providers claude-auth', 'providers:claudeAuth', 'H', 'F', 'R', 'How Claude is signed in'),
  cmd('app providers sign-in', 'providers:claudeSignIn', 'H', 'F', 'W', 'Sign Claude in'),
  cmd('app providers sign-in-wait', 'providers:claudeSignInWait', 'H', 'F', 'R', 'Wait for the Claude sign-in'),
  cmd('app providers sign-in-code', 'providers:claudeSignInCode', 'H', 'F', 'W', 'Give the Claude sign-in code'),
  cmd('app providers sign-in-cancel', 'providers:claudeSignInCancel', 'H', 'F', 'W', 'Cancel the Claude sign-in'),
  cmd('app update state', 'updates:state', 'H', 'F', 'R', 'Is an update ready'),
  cmd('app update check', 'updates:check', 'H', 'F', 'W', 'Check for an update'),
  cmd('app update restart', 'updates:restart', 'H', 'F', 'W', 'Restart into the update'),
  cmd('app linear status', 'linear:status', 'H', 'F', 'R', 'Linear sync state'),
  cmd('open-url', 'app:openExternal', 'H', 'F', 'W', 'Open a URL on the founder\'s screen'),
  cmd('agent-context', '@agent-context', 'A', '-', 'R', 'Exactly what this caller may run', {
    flags: [
      { name: 'noun', type: 'string', description: 'Only this noun\'s commands' },
      { name: 'command', type: 'string', description: 'Only this command ("task create")' },
      { name: 'schemas', type: 'boolean', description: 'Include each command\'s JSON Schema' }
    ],
    examples: ['principia agent-context --json', 'principia agent-context --noun task --schemas --json']
  }),
  cmd('version', '@version', 'A', '-', 'R', 'The command schema and app version'),
  cmd('skills list', '@skills.list', 'A', '-', 'R', 'Skill files for agents that ship with this Principia'),
  cmd('skills get', '@skills.get', 'A', '-', 'R', 'A skill file (principia: how to use this CLI)', { positional: ['name'] }),
  // §9: the window's own event stream, filtered to what the caller may see
  cmd('watch', '@watch', 'A', '-', 'R', 'Stream events (one JSON line each) as they happen', {
    stream: true,
    flags: [
      { name: 'events', type: 'string', description: 'Comma list of event names (default: all the caller may see)' },
      { name: 'companyId', type: 'string', description: 'Only this business (--business)' }
    ],
    examples: ['principia watch --events ask:updated,session:updated --json']
  }),
  cmd('wait', '@wait', 'A', 'M', 'R', 'Wait until a chat, task, run, agent or approval is done, needs you or is idle', {
    generalAny: true,
    flags: [
      { name: 'for', type: 'string', required: true, enum: ['done', 'needs-you', 'idle', 'approval'], description: 'What to wait for' },
      { name: 'chatId', type: 'string', description: 'A chat or terminal (--chat-id s_…)' },
      { name: 'taskId', type: 'string', description: 'A board task' },
      { name: 'runId', type: 'string', description: 'A workflow run' },
      { name: 'agentId', type: 'string', description: 'A live agent (ag_…)' },
      { name: 'approval', type: 'string', description: 'An approval id (ap_…)' },
      { name: 'timeout', type: 'number', description: 'Seconds (default 600, max 3300); exit 7 when it runs out' }
    ],
    examples: ['principia wait --for idle --chat-id s_abc --timeout 300', 'principia wait --for approval --approval ap_x --timeout 60']
  })
]

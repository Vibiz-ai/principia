/** CLI-FIRST.md §11 chat (sessions:* for chats, chat:*, history:*). */
import { cmd, LIST, sessionStart } from '../define'

export const CHAT = [
  cmd('chat list', 'sessions:list', 'A', 'B', 'R', 'Chats and terminals (an agent: its own and what it started)', { list: LIST, general: true, listMine: 'session' }),
  cmd('chat start', 'sessions:create', 'A', 'B', 'W', 'Start a chat (or a terminal) in a business', {
    general: true,
    startsAgent: true,
    positional: ['prompt'],
    expand: sessionStart,
    examples: ['principia chat start "Fix the footer on mobile" --project acme-web --business Acme', 'principia chat start "Draft the launch post" --business Acme --cloud'],
    notes: ['--project is a project name or id (repo_…). An agent\'s own chat: principia business ask <business> <prompt> --agent <name>.']
  }),
  cmd('chat show', 'chat:snapshot', 'A', 'M', 'R', 'A chat\'s transcript', { positional: ['id'], generalAny: true }),
  cmd('chat result', '@chat.result', 'A', 'M', 'R', 'How a chat is doing (working, needs_you, done) and its latest answer', {
    positional: ['id'],
    generalAny: true,
    flags: [
      { name: 'id', type: 'string', required: true, description: 'The chat (session id)' },
      { name: 'waitS', type: 'number', description: 'Wait up to this many seconds for its turn to end (max 600)' }
    ],
    examples: ['principia chat result s_abc --wait-s 120']
  }),
  cmd('chat send', 'chat:send', 'A', 'M', 'W', 'Send a message to a chat', { positional: ['id', 'text'], generalAny: true }),
  cmd('chat interrupt', 'chat:interrupt', 'A', 'M', 'W', 'Stop the current turn', { positional: ['id'], generalAny: true }),
  cmd('chat model', 'chat:setModel', 'A', 'M', 'W', 'Change a chat\'s model'),
  cmd('chat files', 'chat:files', 'A', 'M', 'R', 'Files a chat can mention'),
  cmd('chat rename', 'sessions:rename', 'A', 'M', 'W', 'Rename a chat'),
  cmd('chat stop', 'sessions:kill', 'A', 'M', 'W', 'Stop a chat or terminal', { positional: ['id'], generalAny: true }),
  cmd('chat restart', 'sessions:restart', 'A', 'M', 'W', 'Start an ended chat again', { positional: ['id'], startsAgent: true }),
  cmd('chat retry', 'sessions:retry', 'A', 'M', 'W', 'Retry a chat that failed to start', { positional: ['id'], startsAgent: true }),
  cmd('chat handoff', 'sessions:handoff', 'A', 'M', 'W', 'Hand a chat to Claude or Codex', { startsAgent: true }),
  cmd('chat answer', 'chat:answer', 'H', 'F', 'W', 'Answer a chat\'s permission prompt (never an agent)'),
  cmd('chat mode', 'chat:setPermissionMode', 'H', 'F', 'W', 'Change a chat\'s permission mode (it widens permissions)'),
  cmd('chat queue-edit', 'chat:queueEdit', 'H', 'F', 'W', 'Edit a queued message'),
  cmd('chat to-terminal', 'chat:toTerminal', 'H', 'F', 'W', 'Open a chat as a terminal'),
  cmd('chat to-chat', 'chat:toChat', 'H', 'F', 'W', 'Open a terminal as a chat'),
  cmd('chat remove', 'sessions:remove', 'H', 'F', 'X:delete', 'Remove a chat and its transcript', { positional: ['id'] }),
  cmd('chat history list', 'history:list', 'A', 'B', 'R', 'Past Claude and Codex conversations', { list: { defaultLimit: 50, maxLimit: 500, native: true } }),
  // a conversation id is a UUID: its business is the business of the repo its folder is in (scope.ts 'history')
  cmd('chat history show', 'history:get', 'A', 'B', 'R', 'One past conversation', { idKinds: { id: 'history' } }),
  cmd('chat history resume', 'history:resume', 'A', 'B', 'W', 'Resume a past conversation', { startsAgent: true, idKinds: { id: 'history' } })
]

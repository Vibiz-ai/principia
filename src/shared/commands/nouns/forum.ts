/** CLI-FIRST.md §11 forum (forum:*). */
import { cmd } from '../define'

export const FORUM = [
  cmd('forum state', 'forum:state', 'A', 'B', 'R', 'Forum channels and unread counts', { slack: true }),
  cmd('forum read', 'forum:messages', 'A', 'B', 'R', 'Messages in a channel', { list: { defaultLimit: 50, maxLimit: 500, native: true }, slack: true }),
  cmd('forum thread', 'forum:thread', 'A', 'B', 'R', 'One thread', { slack: true }),
  cmd('forum invites', 'forum:invites', 'A', 'B', 'R', 'Forum invites'),
  cmd('forum post', 'forum:post', 'A', 'B', 'W', 'Post (or reply) in the Forum'),
  cmd('forum edit', 'forum:edit', 'A', 'B', 'W', 'Edit your message'),
  cmd('forum react', 'forum:react', 'A', 'B', 'W', 'React to a message'),
  cmd('forum mark-read', 'forum:markRead', 'A', 'B', 'W', 'Mark a channel read'),
  cmd('forum channel new', 'forum:createChannel', 'A', 'B', 'W', 'Create a channel'),
  cmd('forum channel update', 'forum:updateChannel', 'A', 'B', 'W', 'Change a channel'),
  cmd('forum channel membership', 'forum:membership', 'A', 'B', 'W', 'Join or leave a channel'),
  cmd('forum dm', 'forum:openDm', 'A', 'B', 'W', 'Open a direct message'),
  cmd('forum conversation start', 'forum:startConversation', 'A', 'B', 'W', 'Start a conversation between agents', { startsAgent: true }),
  cmd('forum conversation run', 'forum:runConversation', 'A', 'B', 'W', 'Run a conversation', { startsAgent: true }),
  cmd('forum collab', 'forum:collab', 'A', 'B', 'W', 'Agents work together on something', { startsAgent: true }),
  cmd('forum to-task', 'forum:toTask', 'A', 'B', 'W', 'Turn a message into a task'),
  cmd('forum decide', 'forum:decide', 'H', 'F', 'W', 'Decide a Forum question'),
  cmd('forum answer', 'forum:answer', 'H', 'F', 'W', 'Answer a Forum question'),
  cmd('forum invite', 'forum:invite', 'H', 'F', 'W', 'Invite someone'),
  cmd('forum revoke-invite', 'forum:revokeInvite', 'H', 'F', 'X:delete', 'Revoke an invite'),
  cmd('forum accept-invite', 'forum:acceptInvite', 'H', 'F', 'W', 'Accept an invite')
]

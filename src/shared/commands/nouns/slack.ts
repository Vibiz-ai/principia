/** CLI-FIRST.md §11 slack (slack:*, slackTriggers:*). */
import { cmd, LIST } from '../define'

export const SLACK = [
  cmd('slack status', 'slack:status', 'A', 'B', 'R', 'Is Slack connected'),
  cmd('slack channels', 'slack:channels', 'A', 'B', 'R', 'Slack channels', { list: LIST }),
  cmd('slack users', 'slack:users', 'A', 'B', 'R', 'Slack users', { list: LIST }),
  cmd('slack messages', 'slack:messages', 'A', 'B', 'R', 'Messages in a Slack channel', { list: LIST }),
  cmd('slack thread', 'slack:thread', 'A', 'B', 'R', 'A Slack thread'),
  cmd('slack permalink', 'slack:permalink', 'A', 'B', 'R', 'A link to a Slack message'),
  cmd('slack company', 'slack:company', 'A', 'B', 'R', 'Which business Slack belongs to'),
  cmd('slack drafts', 'slack:drafts', 'A', 'B', 'R', 'Draft replies waiting', { list: LIST }),
  cmd('slack draft show', 'slack:draftGet', 'A', 'B', 'R', 'One draft reply'),
  cmd('slack draft decide', 'slack:draftDecide', 'A', 'B', 'X:public_post', 'Send or discard a draft reply'),
  cmd('slack connect', 'slack:connect', 'H', 'F', 'W', 'Connect Slack'),
  cmd('slack disconnect', 'slack:disconnect', 'H', 'F', 'W', 'Disconnect Slack'),
  cmd('slack test', 'slack:test', 'H', 'F', 'W', 'Test the Slack connection'),
  cmd('slack retry', 'slack:retry', 'H', 'F', 'W', 'Retry connecting Slack'),
  cmd('slack manifest', 'slack:manifest', 'H', 'F', 'R', 'The Slack app manifest'),
  cmd('slack join', 'slack:join', 'H', 'F', 'W', 'Join a Slack channel'),
  cmd('slack join-all', 'slack:joinAll', 'H', 'F', 'W', 'Join every Slack channel'),
  cmd('slack mark-read', 'slack:markRead', 'H', 'F', 'W', 'Mark Slack read'),
  cmd('slack backfill', 'slack:backfill', 'H', 'F', 'W', 'Fetch older Slack messages'),
  cmd('slack test-alert', 'slack:testAlert', 'H', 'F', 'W', 'Send a test alert to yourself'),
  cmd('slack set-company', 'slack:setCompany', 'H', 'F', 'W', 'Link Slack to a business'),
  cmd('slack ask-agent', 'slack:askAgent', 'H', 'F', 'W', 'Ask an agent about a Slack thread', { startsAgent: true }),
  cmd('slack trigger list', 'slackTriggers:list', 'A', 'B', 'R', 'Slack triggers', { list: LIST }),
  cmd('slack trigger events', 'slackTriggers:events', 'A', 'B', 'R', 'What a Slack trigger did', { list: LIST }),
  cmd('slack trigger create', 'slackTriggers:create', 'H', 'F', 'W', 'Create a Slack trigger'),
  cmd('slack trigger update', 'slackTriggers:update', 'H', 'F', 'W', 'Change a Slack trigger'),
  cmd('slack trigger enable', 'slackTriggers:setEnabled', 'H', 'F', 'W', 'Turn a Slack trigger on or off', { undo: 'slack trigger enable' }),
  cmd('slack trigger test', 'slackTriggers:test', 'H', 'F', 'W', 'Test a Slack trigger'),
  cmd('slack trigger remove', 'slackTriggers:remove', 'H', 'F', 'X:delete', 'Remove a Slack trigger')
]

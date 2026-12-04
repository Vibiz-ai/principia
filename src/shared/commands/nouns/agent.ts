/** CLI-FIRST.md §11 agent (companyAgents:*, agents:*, chat:openAgent, chat:sendAgent). */
import { cmd, LIST } from '../define'

export const AGENT = [
  cmd('agent list', 'companyAgents:list', 'A', 'B', 'R', 'The agents (seats) of a business', { list: LIST, general: true }),
  cmd('agent show', '@agent.show', 'A', 'B', 'R', 'One agent (seat) of a business with its live chat, if one runs', {
    positional: ['agent'],
    general: true,
    flags: [{ name: 'agent', type: 'string', required: true, description: 'The agent: its id (agt_…) or its name in the business' }],
    examples: ['principia agent show "Content writer" --business Acme --json']
  }),
  cmd('agent save', 'companyAgents:save', 'H', 'F', 'W', 'Create or change an agent'),
  cmd('agent archive', 'companyAgents:archive', 'H', 'F', 'W', 'Archive an agent'),
  cmd('agent pause', 'companyAgents:pause', 'H', 'F', 'W', 'Pause an agent', { undo: 'agent resume' }),
  cmd('agent resume', 'companyAgents:resume', 'H', 'F', 'W', 'Resume an agent', { undo: 'agent pause' }),
  cmd('agent ask', 'chat:sendAgent', 'A', 'B', 'W', 'Send work to an agent in its own chat', { general: true, startsAgent: true, positional: ['agentId', 'text'] }),
  cmd('agent open', 'chat:openAgent', 'A', 'B', 'W', 'Open (or start) an agent\'s own chat', { general: true, startsAgent: true }),
  cmd('agent live list', 'agents:list', 'A', 'B', 'R', 'Live agents (running, waiting, idle)', { list: { defaultLimit: 50, maxLimit: 500, native: true } }),
  cmd('agent live show', 'agents:get', 'A', 'B', 'R', 'One live agent with its subagents, events and asks', { positional: ['id'] }),
  cmd('agent events', 'agents:events', 'A', 'B', 'R', 'A live agent\'s activity events', { list: { defaultLimit: 50, maxLimit: 500, native: true }, positional: ['agentId'] }),
  cmd('agent reply', 'agents:reply', 'A', 'M', 'W', 'Type a reply into a live terminal agent', { positional: ['agentId', 'text'] })
]

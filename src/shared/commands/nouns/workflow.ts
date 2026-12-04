/** CLI-FIRST.md §11 workflow (workflows:*, runs:*, schedules:*, author:*, marketplace:*). */
import { cmd, LIST } from '../define'

export const WORKFLOW = [
  cmd('workflow list', 'workflows:list', 'A', 'B', 'R', 'Workflows (routines)', { list: LIST }),
  cmd('workflow show', 'workflows:get', 'A', 'B', 'R', 'One workflow', { positional: ['id'] }),
  cmd('workflow validate', 'workflows:validate', 'A', 'B', 'R', 'Check a workflow draft'),
  // agents write routines only through an approval (today's author drafts)
  cmd('workflow create', 'workflows:create', 'A', 'B', 'W', 'Create a workflow', { agentApproval: 'routine' }),
  cmd('workflow update', 'workflows:update', 'A', 'B', 'W', 'Change a workflow', { agentApproval: 'routine' }),
  cmd('workflow duplicate', 'workflows:duplicate', 'H', 'F', 'W', 'Duplicate a workflow'),
  cmd('workflow export', 'workflows:export', 'H', 'F', 'R', 'Export a workflow'),
  cmd('workflow import', 'workflows:import', 'H', 'F', 'W', 'Import a workflow'),
  cmd('workflow remove', 'workflows:remove', 'H', 'F', 'X:delete', 'Remove a workflow', { positional: ['id'] }),
  // agents: through the author broker's run grants (a standing grant pinned to the workflow's content, else the
  // founder's approval card); wire.ts agentRoutes['runs:start']
  cmd('workflow run', 'runs:start', 'A', 'B', 'W', 'Run a workflow', { startsAgent: true, notes: ['An agent runs a workflow on a standing run grant, or after the founder approves'] }),
  cmd('workflow runs', 'runs:list', 'A', 'B', 'R', 'Runs', { list: LIST }),
  cmd('workflow run show', 'runs:get', 'A', 'B', 'R', 'One run', { positional: ['id'] }),
  cmd('workflow run log', 'runs:stepLog', 'A', 'B', 'R', 'A step\'s log'),
  cmd('workflow run cancel', 'runs:cancel', 'A', 'M', 'W', 'Cancel a run', { positional: ['id'] }),
  cmd('workflow run rerun', 'runs:rerun', 'A', 'B', 'W', 'Run again', { startsAgent: true, agentApproval: 'routine' }),
  cmd('workflow run retry-at', 'runs:retryAt', 'H', 'F', 'W', 'Retry a run later'),
  cmd('workflow schedule list', 'schedules:list', 'A', 'B', 'R', 'Schedules', { list: LIST }),
  cmd('workflow schedule preview', 'schedules:preview', 'A', 'B', 'R', 'When a schedule would fire'),
  cmd('workflow schedule events', 'schedules:events', 'A', 'B', 'R', 'What a schedule did', { list: LIST }),
  cmd('workflow schedule create', 'schedules:create', 'A', 'B', 'W', 'Create a schedule', { agentApproval: 'routine' }),
  cmd('workflow schedule update', 'schedules:update', 'A', 'B', 'W', 'Change a schedule', { agentApproval: 'routine' }),
  cmd('workflow schedule run', 'schedules:runNow', 'A', 'B', 'W', 'Run a schedule now', { startsAgent: true, agentApproval: 'routine' }),
  cmd('workflow schedule enable', 'schedules:setEnabled', 'H', 'F', 'W', 'Turn a schedule on or off', { undo: 'workflow schedule enable' }),
  cmd('workflow schedule skip-next', 'schedules:skipNext', 'H', 'F', 'W', 'Skip the next firing'),
  cmd('workflow schedule pause-all', 'schedules:pauseAll', 'H', 'F', 'W', 'Pause every schedule'),
  cmd('workflow schedule remove', 'schedules:remove', 'H', 'F', 'X:delete', 'Remove a schedule'),
  cmd('workflow draft list', 'author:list', 'A', 'B', 'R', 'Routine drafts agents proposed', { list: LIST }),
  cmd('workflow draft show', 'author:get', 'A', 'B', 'R', 'One routine draft'),
  cmd('workflow draft grants', 'author:grants', 'A', 'B', 'R', 'Run grants of routines'),
  cmd('workflow draft decide', 'author:decide', 'H', 'F', 'W', 'Approve or reject a routine draft'),
  cmd('workflow draft revoke-run', 'author:revokeRun', 'H', 'F', 'W', 'Revoke a run grant'),
  cmd('workflow market list', 'marketplace:list', 'A', 'B', 'R', 'Workflows you can install', { list: LIST }),
  cmd('workflow market preview', 'marketplace:preview', 'A', 'B', 'R', 'Preview a marketplace workflow'),
  cmd('workflow market install', 'marketplace:install', 'H', 'F', 'W', 'Install a marketplace workflow')
]

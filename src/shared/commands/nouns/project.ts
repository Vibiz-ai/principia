/** CLI-FIRST.md §11 project (repos:*, profiles:*), worktree (worktrees:*) and terminal (processes:*). */
import { cmd, LIST } from '../define'

export const PROJECT = [
  cmd('project list', 'repos:list', 'A', 'B', 'R', 'Projects (repositories)', { list: LIST }),
  cmd('project siblings', 'repos:siblings', 'A', 'B', 'R', 'Folders next to a project'),
  cmd('project add', 'repos:add', 'H', 'F', 'W', 'Add a project folder'),
  cmd('project update', 'repos:update', 'H', 'F', 'W', 'Change a project'),
  cmd('project move', 'repos:move', 'H', 'F', 'W', 'Move a project folder'),
  cmd('project remove', 'repos:remove', 'H', 'F', 'X:delete', 'Remove a project from Principia'),
  cmd('project profile list', 'profiles:list', 'A', 'B', 'R', 'Agent profiles', { list: LIST }),
  cmd('project profile create', 'profiles:create', 'H', 'F', 'W', 'Create an agent profile'),
  cmd('project profile update', 'profiles:update', 'H', 'F', 'W', 'Change an agent profile'),
  cmd('project profile remove', 'profiles:remove', 'H', 'F', 'X:delete', 'Remove an agent profile')
]

export const WORKTREE = [
  cmd('worktree list', 'worktrees:list', 'A', 'B', 'R', 'Worktrees', { list: LIST }),
  cmd('worktree branches', 'worktrees:branches', 'A', 'B', 'R', 'Branches of a project'),
  cmd('worktree remove', 'worktrees:remove', 'A', 'B', 'X:delete', 'Remove a worktree'),
  cmd('worktree delete-branches', 'worktrees:deleteBranches', 'H', 'F', 'X:delete', 'Delete branches')
]

export const TERMINAL = [
  cmd('terminal list', 'sessions:list', 'A', 'B', 'R', 'Terminals and chats', { list: LIST }),
  cmd('terminal leftovers', 'processes:leftovers', 'H', 'F', 'R', 'Processes an earlier run left behind'),
  cmd('terminal stop', 'processes:stop', 'H', 'F', 'W', 'Stop leftover processes')
]

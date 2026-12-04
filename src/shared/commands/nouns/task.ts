/** CLI-FIRST.md §11 task (tasks:*, taskWork:*, plans:*). */
import { cmd, LIST } from '../define'

export const TASK = [
  cmd('task list', 'tasks:list', 'A', 'B', 'R', 'Tasks on a business\'s board', { list: LIST, general: true, examples: ['principia task list --status in_progress --agent "Content writer" --business Acme'] }),
  cmd('task show', 'tasks:get', 'A', 'B', 'R', 'One task with its comments and work', { positional: ['id'], general: true }),
  cmd('task create', 'tasks:create', 'A', 'B', 'W', 'File a task on a business\'s board', {
    general: true,
    slack: true,
    positional: ['title'],
    // `task create "Fix the footer" --brief "…" [--parent task_…] [--repo-id repo_…]`, or the full `--task '{…}'`
    expand: (a) => {
      if (a.task !== undefined || typeof a.title !== 'string') return a
      const { title, brief, description, parent, parentId, repoId, priority, status, assigneeProfileId, companyId, ...rest } = a
      return {
        ...rest,
        task: {
          title,
          description: typeof brief === 'string' ? brief : typeof description === 'string' ? description : '',
          ...(typeof companyId === 'string' ? { companyId } : {}),
          repoId: typeof repoId === 'string' ? repoId : null,
          status: typeof status === 'string' ? status : 'todo',
          priority: typeof priority === 'number' ? priority : 0,
          source: 'manual',
          sourceUrl: null,
          externalId: null,
          assigneeProfileId: typeof assigneeProfileId === 'string' ? assigneeProfileId : null,
          parentId: typeof parentId === 'string' ? parentId : typeof parent === 'string' ? parent : null,
          dependencyIds: []
        }
      }
    },
    examples: ['principia task create "Fix the footer" --brief "It overlaps on mobile" --business Acme']
  }),
  cmd('task update', 'tasks:update', 'A', 'B', 'W', 'Change a task', { undo: 'task update' }),
  cmd('task comment', 'tasks:comment', 'A', 'B', 'W', 'Comment on a task', { positional: ['id', 'message'], examples: ['principia task comment task_… "Shipped in #42"'] }),
  cmd('task brief', 'tasks:brief', 'A', 'B', 'W', 'Edit a task\'s brief'),
  cmd('task assign', 'tasks:assign', 'A', 'B', 'W', 'Give a task to an agent'),
  cmd('task start', 'tasks:start', 'A', 'B', 'W', 'Start work on a task', { startsAgent: true }),
  cmd('task stop', 'tasks:stop', 'A', 'M', 'W', 'Stop work on a task'),
  cmd('task pause', 'tasks:pause', 'A', 'M', 'W', 'Pause a task'),
  cmd('task approve', 'tasks:approve', 'H', 'F', 'W', 'Approve finished work'),
  cmd('task send-back', 'tasks:sendBack', 'H', 'F', 'W', 'Send work back with a note'),
  cmd('task answer', 'tasks:answer', 'H', 'F', 'W', 'Answer a task\'s question'),
  cmd('task unpark', 'tasks:unpark', 'H', 'F', 'W', 'Unpark a task'),
  cmd('task accept-route', 'tasks:acceptRoute', 'H', 'F', 'W', 'Accept a suggested route'),
  cmd('task takeover', 'tasks:takeover', 'H', 'F', 'W', 'Take over a task yourself'),
  cmd('task preview-github', 'tasks:previewGithub', 'A', 'B', 'R', 'Preview a GitHub issue as a task'),
  cmd('task work start', 'taskWork:start', 'A', 'B', 'W', 'Give a task its own worktree', { startsAgent: true }),
  cmd('task work refresh', 'taskWork:refresh', 'A', 'B', 'W', 'Refresh a task\'s worktree state'),
  cmd('task work resolve-gone', 'taskWork:resolveGone', 'A', 'B', 'W', 'Settle a worktree that disappeared'),
  cmd('task work merge', 'taskWork:merge', 'A', 'B', 'X:publish_code', 'Merge a task\'s work into the default branch'),
  cmd('task work remove', 'taskWork:remove', 'A', 'B', 'X:delete', 'Remove a task\'s worktree'),
  cmd('task plan list', 'plans:list', 'A', 'B', 'R', 'Plans', { list: LIST }),
  cmd('task plan show', 'plans:get', 'A', 'B', 'R', 'One plan'),
  cmd('task plan create', 'plans:create', 'A', 'B', 'W', 'Draft a plan'),
  cmd('task plan redraft', 'plans:redraft', 'A', 'B', 'W', 'Redraft a plan'),
  cmd('task plan save', 'plans:saveDraft', 'A', 'B', 'W', 'Save a plan draft'),
  cmd('task plan approve', 'plans:approve', 'H', 'F', 'W', 'Approve a plan'),
  cmd('task plan autonomy', 'plans:setAutonomy', 'H', 'F', 'W', 'Set a plan\'s autonomy'),
  cmd('task plan start', 'plans:start', 'H', 'F', 'W', 'Start a plan'),
  cmd('task plan pass', 'plans:pass', 'H', 'F', 'W', 'Pass a plan step'),
  cmd('task plan send-back', 'plans:sendBack', 'H', 'F', 'W', 'Send a plan back'),
  cmd('task plan resume', 'plans:resume', 'H', 'F', 'W', 'Resume a plan'),
  cmd('task plan pause', 'plans:pause', 'H', 'F', 'W', 'Pause a plan'),
  cmd('task plan archive', 'plans:archive', 'H', 'F', 'W', 'Archive a plan'),
  cmd('task plan publish', 'plans:publish', 'H', 'F', 'W', 'Publish a plan'),
  cmd('task plan discard', 'plans:discard', 'H', 'F', 'X:delete', 'Discard a plan')
]

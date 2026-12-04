/** CLI-FIRST.md §11 project (repos:*, profiles:*), worktree (worktrees:*) and terminal (processes:*). */
import { cmd, LIST, sessionStart } from '../define'

export const PROJECT = [
  cmd('project list', 'repos:list', 'A', 'B', 'R', 'Projects (repositories)', { list: LIST }),
  cmd('project siblings', 'repos:siblings', 'A', 'B', 'R', 'Folders next to a project'),
  cmd('project add', 'repos:add', 'A', 'G', 'W', 'Add project folders (to a business with --business)', {
    positional: ['paths'],
    variadic: true,
    examples: ['principia project add /Users/me/code/site --business Acme', 'principia project add --paths /Users/me/code/site --business Acme'],
    notes: ['A GitHub repository not on this Mac: principia project clone <owner/repo>']
  }),
  cmd('project clone', '@project.clone', 'A', 'G', 'W', 'Clone a GitHub repository and add it as a project', {
    positional: ['url'],
    flags: [
      { name: 'url', type: 'string', required: true, description: 'owner/repo, https://github.com/owner/repo, or an ssh / https clone URL' },
      { name: 'into', type: 'string', description: 'The folder to clone into (default: the projects folder in Settings, else ~/Projects)' }
    ],
    examples: ['principia project clone vercel/next.js --business Acme']
  }),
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
  cmd('worktree create', '@worktree.create', 'A', 'B', 'W', 'Give work its own worktree with an agent: from a GitHub issue or PR (--from), or a title and prompt', {
    general: true,
    startsAgent: true,
    positional: ['project'],
    flags: [
      { name: 'project', type: 'string', required: true, description: 'The project, by name or id (repo_…)' },
      { name: 'from', type: 'string', description: 'A GitHub issue or pull request URL: the work is that issue or PR' },
      { name: 'title', type: 'string', description: 'What the work is called (default: the issue or PR title)' },
      { name: 'prompt', type: 'string', description: 'What to do (default: the issue or PR text)' },
      { name: 'profileId', type: 'string', description: 'The agent profile that works on it (default: the default Claude Code profile, else Codex)' }
    ],
    examples: ['principia worktree create acme-web --from https://github.com/acme/web/issues/12', 'principia worktree create acme-web --title "Dark mode" --prompt "Add a dark mode toggle"']
  }),
  cmd('worktree diff', '@worktree.diff', 'A', 'B', 'R', 'What changed in a worktree (against its base), by file', {
    positional: ['id'],
    list: LIST,
    flags: [
      { name: 'id', type: 'string', required: true, description: 'The worktree (wt_…)' },
      { name: 'stat', type: 'boolean', description: 'Files and line counts only, no patch' }
    ]
  }),
  cmd('worktree pr show', '@worktree.prShow', 'A', 'B', 'R', 'The pull request of a worktree\'s branch', { positional: ['id'], flags: [{ name: 'id', type: 'string', required: true, description: 'The worktree (wt_…)' }] }),
  cmd('worktree pr create', '@worktree.prCreate', 'A', 'B', 'W', 'Open a pull request for a worktree\'s branch', {
    positional: ['id'],
    flags: [
      { name: 'id', type: 'string', required: true, description: 'The worktree (wt_…)' },
      { name: 'title', type: 'string', required: true, description: 'The PR title' },
      { name: 'body', type: 'string', description: 'The PR description' },
      { name: 'draft', type: 'boolean', description: 'Open it as a draft' }
    ]
  }),
  cmd('worktree remove', 'worktrees:remove', 'A', 'B', 'X:delete', 'Remove a worktree'),
  cmd('worktree delete-branches', 'worktrees:deleteBranches', 'H', 'F', 'X:delete', 'Delete branches')
]

export const TERMINAL = [
  cmd('terminal list', 'sessions:list', 'A', 'B', 'R', 'Terminals and chats', { list: LIST }),
  cmd('terminal create', 'sessions:create', 'A', 'B', 'W', 'Open a terminal (a shell, or an agent CLI) in a business', {
    general: true,
    startsAgent: true,
    expand: sessionStart,
    examples: ['principia terminal create --business Acme --project acme-web --profile-id prof_…']
  }),
  cmd('terminal read', '@terminal.read', 'A', 'M', 'R', 'The last lines a terminal printed (--limit lines, --cursor for older)', {
    positional: ['id'],
    generalAny: true,
    flags: [{ name: 'id', type: 'string', required: true, description: 'The terminal (session id)' }]
  }),
  // not generalAny: typing into a shell runs commands. General reaches other businesses' agents with chat send / agent
  // ask; a raw terminal is its own caller's (or the founder's) to type into
  cmd('terminal send', '@terminal.send', 'A', 'M', 'W', 'Type text into a terminal (--enter presses Return; --interrupt sends Ctrl-C first)', {
    positional: ['id', 'text'],
    flags: [
      { name: 'id', type: 'string', required: true, description: 'The terminal (session id)' },
      { name: 'text', type: 'string', description: 'What to type' },
      { name: 'enter', type: 'boolean', description: 'Press Return after the text' },
      { name: 'interrupt', type: 'boolean', description: 'Send Ctrl-C before the text' }
    ]
  }),
  // §9: the wait of one terminal: until its process exits, or its agent goes idle (its turn finished)
  cmd('terminal wait', '@terminal.wait', 'A', 'M', 'R', 'Wait until a terminal exits (--for exit) or its agent is idle (--for idle)', {
    positional: ['id'],
    generalAny: true,
    flags: [
      { name: 'id', type: 'string', required: true, description: 'The terminal (session id)' },
      { name: 'for', type: 'string', enum: ['exit', 'idle'], description: 'What to wait for (default exit)' },
      { name: 'timeout', type: 'number', description: 'Seconds (default 600, max 3300); exit 7 when it runs out' }
    ],
    examples: ['principia terminal wait s_abc --for exit --timeout 120']
  }),
  cmd('terminal close', 'sessions:kill', 'A', 'M', 'W', 'Close a terminal (its process is stopped)', { positional: ['id'], generalAny: true }),
  cmd('terminal leftovers', 'processes:leftovers', 'H', 'F', 'R', 'Processes an earlier run left behind'),
  cmd('terminal stop', 'processes:stop', 'H', 'F', 'W', 'Stop leftover processes')
]

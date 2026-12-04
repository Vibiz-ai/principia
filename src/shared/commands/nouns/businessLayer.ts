/**
 * CLI-FIRST.md §12.1-§12.4 (the Business phase, §13.4): a business's thelastapi projects and its own Claude / Codex
 * logins, the people who may act, and the founder's paired terminals. `principia login` itself is the CLI's own (it
 * has no token yet: src/cli/login.ts and the socket's pairing step), `logout` and the device list are commands.
 */
import { cmd } from '../define'

const PROVIDER = { name: 'provider', type: 'string', required: true, enum: ['claude', 'codex'], description: 'Which sign-in: claude or codex' } as const

export const BUSINESS_LAYER = [
  cmd('business show', '@business.show', 'A', 'B', 'R', 'One business in full: what it is, its projects and agents, which Claude / Codex login it uses, and its thelastapi projects live (site, payments, inbox)', {
    general: true,
    // `business show Acme`: the one positional is the business (dispatch lifts it to --business)
    positional: ['business'],
    flags: [{ name: 'fresh', type: 'boolean', description: 'Read thelastapi now instead of the last minute\'s answer' }],
    examples: ['principia business show Acme --json', 'principia business show --business Acme --json', 'principia business show   # inside a business session: its own'],
    notes: ['thelastapi is read with the vibiz CLI\'s read-only commands and this business\'s own VIBIZ_API_KEY; a project that cannot be read says why in its `error` and the rest still answers.']
  }),
  cmd('business link vibiz', '@business.link.vibiz', 'H', 'F', 'W', 'Link a business to one of its thelastapi projects (by slug)', {
    positional: ['slug'],
    flags: [{ name: 'slug', type: 'string', required: true, description: 'The thelastapi project slug (vibiz projects)' }],
    undo: 'business unlink vibiz',
    examples: ['principia business link vibiz acme-shop --business Acme']
  }),
  cmd('business unlink vibiz', '@business.unlink.vibiz', 'H', 'F', 'W', 'Unlink a thelastapi project from a business (nothing changes on thelastapi)', {
    positional: ['slug'],
    flags: [{ name: 'slug', type: 'string', required: true, description: 'The thelastapi project slug' }],
    undo: 'business link vibiz'
  }),
  cmd('business login', '@business.login', 'H', 'F', 'W', 'Give a business its own Claude or Codex sign-in (the CLI runs the sign-in in your terminal)', {
    positional: ['provider'],
    flags: [PROVIDER, { name: 'run', type: 'boolean', description: 'The CLI runs the sign-in in this terminal (default); --no-run only makes the folder and prints what to run' }],
    examples: ['principia business login claude --business Acme', 'principia business login codex --business Acme --no-run --json'],
    notes: ['Sessions, chats and workflow steps of that business use its own sign-in from then on; every other business keeps the system one.']
  }),
  cmd('business logout', '@business.logout', 'H', 'F', 'X:delete', 'Remove a business\'s own Claude or Codex sign-in (it goes back to the system one)', {
    positional: ['provider'],
    flags: [PROVIDER],
    notes: ['The business folder goes, with the conversations kept in it. The sign-in on the provider\'s side is not revoked: sign out there too if it should end.']
  }),
  cmd('app people list', '@people.list', 'H', 'F', 'R', 'The people who may act in Principia (today: the founder only)'),
  cmd('app cli-devices list', '@cliDevices.list', 'H', 'F', 'R', 'Terminals paired as the founder (principia login)'),
  cmd('app cli-devices pending', '@cliDevices.pending', 'H', 'F', 'R', 'Terminals asking to pair right now, with their codes'),
  cmd('app cli-devices approve', '@cliDevices.approve', 'H', 'F', 'W', 'Let a terminal that asks to pair act as the founder (its code must match)', {
    positional: ['id'],
    flags: [
      { name: 'id', type: 'string', required: true, description: 'The pairing request (pair_…)' },
      { name: 'code', type: 'string', required: true, description: 'The 4-digit code that terminal shows' }
    ]
  }),
  cmd('app cli-devices deny', '@cliDevices.deny', 'H', 'F', 'W', 'Refuse a terminal that asks to pair', {
    positional: ['id'],
    flags: [{ name: 'id', type: 'string', required: true, description: 'The pairing request (pair_…)' }]
  }),
  cmd('app cli-devices revoke', '@cliDevices.revoke', 'H', 'F', 'W', 'Sign a paired terminal out (its token stops working at once)', {
    positional: ['id'],
    flags: [{ name: 'id', type: 'string', required: true, description: 'The paired terminal (tok_…, from app cli-devices list)' }]
  }),
  // §3.3: default off. Bound to the founder's tap: the trust itself is always a card on the Mac or the phone
  cmd('app cli-devices trust', '@cliDevices.trust', 'H', 'F', 'W', 'Trust this paired terminal for some minutes: its plain writes run without a card until then (you confirm this on the Mac or the phone)', {
    positional: ['minutes'],
    flags: [{ name: 'minutes', type: 'number', required: true, description: 'How long, 1 to 60 minutes' }],
    notes: ['Irreversible commands, approvals and key values are never covered: they still ask (or stay in the window). The trust ends at the time, at principia app cli-devices untrust, at logout or when Principia restarts.'],
    examples: ['principia app cli-devices trust 15']
  }),
  cmd('app cli-devices untrust', '@cliDevices.untrust', 'H', 'F', 'W', 'End this terminal\'s trust now: every write asks again'),
  cmd('app cli install', '@cli.install', 'H', 'F', 'W', 'Put the principia command on your PATH (a link in ~/.local/bin, no sudo)', {
    flags: [{ name: 'dir', type: 'string', description: 'Where the link goes (default ~/.local/bin)' }]
  }),
  cmd('app cli uninstall', '@cli.uninstall', 'H', 'F', 'W', 'Remove the principia link this installed', {
    flags: [{ name: 'dir', type: 'string', description: 'Where the link is (default ~/.local/bin)' }]
  }),
  cmd('logout', '@cli.logout', 'H', 'F', 'W', 'Sign this terminal out: its founder token stops working and its file goes')
]

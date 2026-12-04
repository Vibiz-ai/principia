/** CLI-FIRST.md §11 business (company:*, departments:*, board:*, playbooks:*, dashboards:*, onboarding:status). */
import { cmd, LIST } from '../define'

export const BUSINESS = [
  cmd('business list', 'company:list', 'A', 'G', 'R', 'Every business (agents see their own)', { list: LIST }),
  cmd('business overview', 'company:overview', 'A', 'G', 'R', 'Each business at a glance: agents, projects, what is working, what needs you', { general: true }),
  cmd('business dashboard', 'app:dashboard', 'A', 'B', 'R', 'A business home: headlines, needs you, recent work', { general: true }),
  // General's three (the old hq_* tools): headlines, start work, create and set up (CLI-FIRST.md §10 aliases)
  cmd('business headlines', '@business.headlines', 'A', 'G', 'R', 'Every business at a glance: what it does, its agents and projects, what is working, what needs the founder', {
    examples: ['principia business headlines --json']
  }),
  cmd('business ask', '@business.ask', 'A', 'G', 'W', 'Start work in a business: an agent\'s own chat (--agent), else a Claude chat (in --project, or --cloud)', {
    startsAgent: true,
    positional: ['business', 'prompt'],
    flags: [
      { name: 'business', type: 'string', required: true, description: 'The business, by name or id' },
      { name: 'prompt', type: 'string', required: true, description: 'What to do, in full (that chat cannot see this one)' },
      { name: 'agent', type: 'string', description: 'The agent who does it: its name or role' },
      { name: 'project', type: 'string', description: 'A Claude chat only: the project (repository) to work in' },
      { name: 'cloud', type: 'boolean', description: 'A Claude chat only: run it on the founder\'s cloud machine' }
    ],
    examples: ['principia business ask Acme "Write this week\'s newsletter" --agent "Content writer"', 'principia business ask Acme "Fix the footer" --project acme-web']
  }),
  cmd('business setup', '@business.setup', 'A', 'G', 'W', 'Create a business and set it up from a brief: departments, agents, first tasks (Autopilot off)', {
    positional: ['name'],
    flags: [
      { name: 'name', type: 'string', required: true, description: 'The business name' },
      { name: 'brief', type: 'string', required: true, description: 'What it is, what it sells, for whom, the first goals' },
      { name: 'website', type: 'string', description: 'Its website' }
    ],
    notes: ['Only when the founder asked for it in their own words; 3 an hour at most.']
  }),
  cmd('business create', 'company:create', 'H', 'F', 'W', 'Create an empty business'),
  cmd('business update', 'company:update', 'H', 'F', 'W', 'Rename or change a business'),
  cmd('business archive', 'company:archive', 'H', 'F', 'W', 'Archive (or unarchive) a business', { undo: 'business archive' }),
  cmd('business pause', 'company:pause', 'H', 'F', 'W', 'Pause (or resume) everything a business runs', { undo: 'business pause' }),
  cmd('business assign-project', 'company:assignRepo', 'H', 'F', 'W', 'Move a project into a business'),
  cmd('business export', 'company:export', 'H', 'F', 'R', 'Export a business to a file'),
  cmd('business import', 'company:import', 'H', 'F', 'W', 'Import a business from a file'),
  cmd('business import-preview', 'company:previewImport', 'H', 'F', 'R', 'Preview what an import would add'),
  cmd('business passport export', 'company:exportOpenPassport', 'H', 'F', 'R', 'Export the business as an Open Passport'),
  cmd('business passport preview', 'company:previewOpenPassport', 'H', 'F', 'R', 'Preview an Open Passport import'),
  cmd('business passport import', 'company:importOpenPassport', 'H', 'F', 'W', 'Import an Open Passport'),
  cmd('business passport sync', 'company:openPassportSync', 'H', 'F', 'W', 'Sync the Open Passport folder'),
  cmd('business passport connect', 'company:passportConnect', 'H', 'F', 'W', 'Connect a Passport source'),
  cmd('business passport pull', 'company:passportImport', 'H', 'F', 'W', 'Pull from a connected Passport source'),
  cmd('business department list', 'departments:list', 'A', 'B', 'R', 'Departments of a business', { list: LIST }),
  cmd('business department save', 'departments:save', 'H', 'F', 'W', 'Create or change a department'),
  cmd('business department archive', 'departments:archive', 'H', 'F', 'W', 'Archive a department'),
  cmd('business department presets', 'departments:createPresets', 'H', 'F', 'W', 'Add the preset departments'),
  cmd('business autopilot show', 'board:autopilotPreview', 'A', 'B', 'R', 'What Autopilot would do'),
  cmd('business autopilot set', 'board:autopilot', 'H', 'F', 'W', 'Turn Autopilot on or off', { undo: 'business autopilot set' }),
  cmd('business playbook list', 'playbooks:list', 'A', 'B', 'R', 'Autopilot playbooks of a business', { list: LIST }),
  cmd('business playbook summary', 'playbooks:summary', 'A', 'B', 'R', 'Which autopilots are on'),
  cmd('business playbook overview', 'playbooks:overview', 'A', 'B', 'R', 'One playbook in detail'),
  cmd('business playbook on', 'playbooks:turnOn', 'H', 'F', 'W', 'Turn a playbook on', { undo: 'business playbook off' }),
  cmd('business playbook configure', 'playbooks:configure', 'H', 'F', 'W', 'Configure a playbook'),
  cmd('business playbook pause', 'playbooks:setPaused', 'H', 'F', 'W', 'Pause or resume a playbook', { undo: 'business playbook pause' }),
  cmd('business playbook off', 'playbooks:turnOff', 'H', 'F', 'W', 'Turn a playbook off'),
  cmd('business dashboard list', 'dashboards:list', 'A', 'B', 'R', 'Dashboards of a business', { list: LIST }),
  cmd('business dashboard keys', 'dashboards:keys', 'A', 'B', 'R', 'Which keys the dashboards use (names only)'),
  cmd('business dashboard refresh', 'dashboards:refresh', 'A', 'B', 'W', 'Refresh a dashboard'),
  cmd('business dashboard install', 'dashboards:install', 'H', 'F', 'W', 'Install a dashboard'),
  cmd('business dashboard update', 'dashboards:update', 'H', 'F', 'W', 'Change a dashboard'),
  cmd('business dashboard remove', 'dashboards:remove', 'H', 'F', 'X:delete', 'Remove a dashboard'),
  cmd('business onboarding status', 'onboarding:status', 'H', 'F', 'R', 'Where onboarding stands')
]

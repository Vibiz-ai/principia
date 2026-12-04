/**
 * CLI-FIRST.md §1 rule 4, §10: the `hive` server's tool families (task_*, company_*, slack_*, hive_workflow_*) are
 * registry commands. Every call of an old tool name goes through dispatch (audience, scope, idempotency, audit) as the
 * command here, and the command runs the one implementation the broker always had (composite `@hive.tool`), so an
 * action has one code path whichever door it came in by: the `hive` MCP server, `principia mcp`, or the CLI.
 * Pure (bundled into the CLI): the tool's input schema stays with its server's definitions.
 */
import { cmd, type TypedSpec } from './define'

type Rk = 'R' | 'W'
interface HiveToolCommand {
  /** the registry command it is */
  path: string
  risk: Rk
  summary: string
  /** a Slack run may call it (the Slack toolset) */
  slack?: boolean
  positional?: readonly string[]
  /** §8.2: it starts agent work (depth, concurrency and spend limits apply) */
  startsAgent?: boolean
  /** §8.2: it starts agent work when this request key is true */
  startsAgentIf?: string
}

/** old tool name -> its command. Reads are business scope; writes act on the caller's own session or task (`mine`). */
export const HIVE_TOOL_COMMANDS: Readonly<Record<string, HiveToolCommand>> = {
  // DEPARTMENTS.md §6: the task a session or run works on (no id = your own task)
  task_get: { path: 'task get', risk: 'R', summary: 'Your current task (or one by id) with its brief, criteria and comments', positional: ['id'] },
  task_list: { path: 'task find', risk: 'R', summary: 'Tasks of your business, filtered (the agent\'s view of the board)' },
  task_comment: { path: 'task note', risk: 'W', summary: 'Comment on your task (or one this chat tracks or filed)', positional: ['text'] },
  task_report: { path: 'task report', risk: 'W', summary: 'Report your task\'s outcome (done, blocked, …) with a summary' },
  task_ask: { path: 'task ask', risk: 'W', summary: 'Ask the founder something about your task' },
  task_create: { path: 'task file', risk: 'W', summary: 'File a task (a child of your task, or one this chat tracks)', positional: ['title'] },
  task_handoff: { path: 'task handoff', risk: 'W', summary: 'Hand your task to another agent or department' },
  task_brief_edit: { path: 'task brief-edit', risk: 'W', summary: 'Edit a section of your task\'s brief' },
  task_criterion: { path: 'task criterion', risk: 'W', summary: 'Set an acceptance criterion of your task (done, deferred, not_done, open)' },
  task_decide: { path: 'task decide', risk: 'W', summary: 'Record a decision on your task and why' },
  task_attach_proof: { path: 'task proof', risk: 'W', summary: 'Attach proof (a link, a file, a PR) to your task' },
  task_update: { path: 'task edit', risk: 'W', summary: 'Change a task this chat tracks (status, title, brief)' },
  // DEPARTMENTS.md §9: a chat's company tools
  company_departments: { path: 'business departments', risk: 'R', summary: 'Your business\'s departments and agents (who does what)' },
  company_file_task: { path: 'business file-task', risk: 'W', summary: 'File a task on your business\'s board for the right department (start: true starts its agent now)', positional: ['title'], startsAgentIf: 'start' },
  company_create_department: { path: 'business create-department', risk: 'W', summary: 'Propose a new department (the founder confirms)' },
  // SLACK.md §11: the Slack toolset (session owners; steps of Slack runs)
  slack_list_channels: { path: 'slack list-channels', risk: 'R', summary: 'Slack channels you may read' },
  slack_read_thread: { path: 'slack read-thread', risk: 'R', summary: 'A Slack thread (or a channel\'s recent messages)' },
  slack_search: { path: 'slack find', risk: 'R', summary: 'Search Slack messages', positional: ['query'] },
  slack_draft_reply: { path: 'slack draft-reply', risk: 'W', summary: 'Draft a Slack reply for the founder to send', slack: true },
  slack_post: { path: 'slack post', risk: 'W', summary: 'Post to Slack (as set up for this run)', slack: true },
  principia_start_session: { path: 'slack start-session', risk: 'W', summary: 'Start a coding chat from a Slack run', slack: true, startsAgent: true },
  // AUTHORING.md: routines (writes become a draft the founder approves on a card)
  hive_workflow_schema: { path: 'workflow schema', risk: 'R', summary: 'The routine (workflow) authoring schema: nodes, templating, examples' },
  hive_repos_list: { path: 'workflow repos', risk: 'R', summary: 'Projects a routine may work in' },
  hive_profiles_list: { path: 'workflow profiles', risk: 'R', summary: 'Agent profiles a routine step may use' },
  hive_workflow_list: { path: 'workflow find', risk: 'R', summary: 'Saved routines (search by name)' },
  hive_workflow_get: { path: 'workflow get', risk: 'R', summary: 'One saved routine', positional: ['id'] },
  hive_workflow_validate: { path: 'workflow check', risk: 'R', summary: 'Validate a routine draft (errors, warnings, normalized form)' },
  hive_workflow_create: { path: 'workflow propose', risk: 'W', summary: 'Propose a new routine: the founder approves it on a card' },
  hive_workflow_update: { path: 'workflow propose-update', risk: 'W', summary: 'Propose a change to a routine: the founder approves it on a card' },
  hive_workflow_run: { path: 'workflow start', risk: 'W', summary: 'Run a saved routine (on a run grant, or after the founder approves)', startsAgent: true },
  hive_draft_status: { path: 'workflow draft-status', risk: 'R', summary: 'Where a routine you proposed stands (pending, approved, rejected)' },
  hive_run_get: { path: 'workflow run-status', risk: 'R', summary: 'A routine run you started: its status and steps', positional: ['run_id'] }
}

export const HIVE_TOOL_COMPOSITE = 'hive.tool'

/** The old tool name of a bridged command path ('task report' -> task_report), else null. */
const BY_PATH = new Map(Object.entries(HIVE_TOOL_COMMANDS).map(([tool, c]) => [c.path, tool]))
export const hiveToolOf = (path: readonly string[]): string | null => BY_PATH.get(path.join(' ')) ?? null
export const isHiveToolCommand = (tool: string): boolean => Object.prototype.hasOwnProperty.call(HIVE_TOOL_COMMANDS, tool)

/** The registry entries (all through composite `@hive.tool`). */
export const HIVE_TOOL_SPECS: readonly TypedSpec<`@${string}`>[] = Object.values(HIVE_TOOL_COMMANDS).map((c) =>
  cmd(c.path, `@${HIVE_TOOL_COMPOSITE}`, 'A', c.risk === 'R' ? 'B' : 'M', c.risk, c.summary, {
    ...(c.slack ? { slack: true } : {}),
    ...(c.positional ? { positional: c.positional } : {}),
    ...(c.startsAgent ? { startsAgent: true } : {}),
    ...(c.startsAgentIf ? { startsAgentIf: c.startsAgentIf } : {}),
    notes: ['Runs inside a Principia session or step (it acts as that session or its task).']
  })
)

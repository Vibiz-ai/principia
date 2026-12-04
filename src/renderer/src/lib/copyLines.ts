/**
 * CLI-FIRST.md §13.6 acceptance 4: every action menu has "Copy as Command". These are the `principia …` lines each
 * noun page's actions are, with the args the window's own action sends, so the pasted line does the same thing.
 * Pure (no window; main's tests dispatch every one through the command layer). Menus: lib/copyCommands.ts.
 */
import type { TaskStatus } from '@shared/company'
import { formatCommand } from '@shared/commands/argv'
import { byPath } from '@shared/commands/registry'

export interface CopyCmd {
  id: string
  label: string
  path: string
  args: Record<string, unknown>
}

/** A task's actions on the board and in its details: show, move, assign, start work, comment. */
export function taskCommands(t: { id: string; status?: TaskStatus; agentId?: string | null; profileId?: string | null }): CopyCmd[] {
  const next: TaskStatus = t.status === 'todo' ? 'in_review' : 'todo'
  return [
    { id: 'show', label: 'Show it (task show)', path: 'task show', args: { id: t.id } },
    { id: 'move', label: `Move it (task update --patch status)`, path: 'task update', args: { id: t.id, patch: { status: next } } },
    { id: 'assign', label: 'Assign it to an agent (task assign)', path: 'task assign', args: { id: t.id, agentId: t.agentId ?? 'AGENT_ID' } },
    { id: 'start', label: 'Start work (task start)', path: 'task start', args: { id: t.id, ...(t.profileId ? { profileId: t.profileId } : {}) } },
    { id: 'comment', label: 'Add a comment (task comment)', path: 'task comment', args: { id: t.id, message: 'Your note' } }
  ]
}

/** The Tasks page's toolbar: the board as a list, and a new task. */
export function boardCommands(companyId: string | null): CopyCmd[] {
  const biz = companyId ? { companyId } : {}
  return [
    { id: 'list', label: 'List the tasks (task list)', path: 'task list', args: { ...biz } },
    { id: 'create', label: 'Add a task (task create)', path: 'task create', args: { title: 'What to do', ...biz } }
  ]
}

/** The Agents page: the business's agents, and one agent's pause / resume / own chat. */
export function agentCommands(companyId: string, agent?: { id: string; paused?: boolean } | null): CopyCmd[] {
  const out: CopyCmd[] = [{ id: 'list', label: 'List the agents (agent list)', path: 'agent list', args: { companyId } }]
  if (agent) {
    out.push(
      agent.paused
        ? { id: 'resume', label: 'Resume it (agent resume)', path: 'agent resume', args: { id: agent.id } }
        : { id: 'pause', label: 'Pause it (agent pause)', path: 'agent pause', args: { id: agent.id } },
      { id: 'open', label: 'Open its chat (agent open)', path: 'agent open', args: { agentId: agent.id } }
    )
  }
  return out
}

/** The Workflows page: the list, the runs, and one workflow's show / run. */
export function workflowCommands(companyId: string, workflow?: { id: string } | null): CopyCmd[] {
  const out: CopyCmd[] = [
    { id: 'list', label: 'List workflows (workflow list)', path: 'workflow list', args: { companyId } },
    { id: 'runs', label: 'List runs (workflow runs)', path: 'workflow runs', args: { companyId } }
  ]
  if (workflow) {
    out.push(
      { id: 'show', label: 'Show it (workflow show)', path: 'workflow show', args: { id: workflow.id } },
      { id: 'run', label: 'Run it (workflow run)', path: 'workflow run', args: { target: { kind: 'workflow', workflowId: workflow.id, inputs: {} }, companyId } }
    )
  }
  return out
}

/** The Memory page: what the business remembers and its facts. */
export function memoryCommands(companyId: string): CopyCmd[] {
  return [
    { id: 'overview', label: 'What it remembers (memory overview)', path: 'memory overview', args: { companyId } },
    { id: 'facts', label: 'Its facts (memory facts)', path: 'memory facts', args: { scope: 'all', companyId } }
  ]
}

/**
 * The Keys page: key names (never values), saving one (the value is read from stdin, never a flag), connections.
 * No business = the Shared keys (every business gets them), as in the window.
 */
export function keysCommands(companyId: string | null, name?: string | null): CopyCmd[] {
  const biz = companyId ? { companyId } : {}
  return [
    { id: 'list', label: 'List key names (keys list)', path: 'keys list', args: { ...biz } },
    { id: 'set', label: 'Save a key (keys set, value from stdin)', path: 'keys set', args: { name: name || 'KEY_NAME', ...biz } },
    ...(companyId ? [{ id: 'connections', label: 'Connected services (connection list)', path: 'connection list', args: { companyId } }] : [])
  ]
}

/** The Cloud page: the link, the machine, waking it. */
export function cloudCommands(): CopyCmd[] {
  return [
    { id: 'state', label: 'Is a cloud linked (cloud state)', path: 'cloud state', args: {} },
    { id: 'machine', label: 'The machine (cloud machine show)', path: 'cloud machine show', args: {} },
    { id: 'wake', label: 'Wake the machine (cloud machine wake)', path: 'cloud machine wake', args: {} }
  ]
}

/** The lines themselves (a tooltip, tests). */
export const commandLines = (cmds: CopyCmd[]): string[] =>
  cmds.map((c) => {
    const spec = byPath(c.path.split(' '))
    if (!spec) throw new Error(`Unknown command: ${c.path}`)
    return formatCommand(spec, c.args)
  })

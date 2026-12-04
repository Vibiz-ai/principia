/**
 * CLI-FIRST.md §13.6 acceptance 4: every action menu has "Copy as Command". A source test: each noun page (Chats,
 * Tasks, Projects, Agents, Workflows, Memory, Keys, Cloud, Activity) offers it, and the board's actions run as the
 * commands the lines say (cmd('task …')). The lines themselves are checked against the layer in
 * src/main/commands/__tests__/copy-commands.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf8')

const PAGES: Record<string, { file: string; uses: RegExp }> = {
  chats: { file: 'state/store.ts', uses: /label: 'Copy as Command'/ },
  'tasks (toolbar)': { file: 'views/BoardView.tsx', uses: /copyMenu\(boardCommands\(company\?\.id/ },
  'tasks (toolbar, departments off)': { file: 'views/BoardView.tsx', uses: /copyMenu\(boardCommands\(scope/ },
  'tasks (a task)': { file: 'components/board/TaskInspector.tsx', uses: /copyMenu\(taskCommands\(/ },
  projects: { file: 'views/ProjectsView.tsx', uses: /copyCommand\(/ },
  'agents (toolbar)': { file: 'views/TeamView.tsx', uses: /copyMenu\(agentCommands\(company\.id\)\)/ },
  'agents (departments off)': { file: 'views/TeamView.tsx', uses: /copyMenu\(agentCommands\(scope \?\? PERSONAL_COMPANY_ID\)\)/ },
  'agents (an agent)': { file: 'views/TeamView.tsx', uses: /onContextMenu[\s\S]{0,200}copyMenu\(agentCommands\(agent\.companyId/ },
  'workflows (toolbar)': { file: 'views/WorkflowsView.tsx', uses: /copyMenu\(workflowCommands\(/ },
  'workflows (a workflow)': { file: 'views/WorkflowsView.tsx', uses: /copySubmenu\(cmds\)/ },
  memory: { file: 'views/MemoryView.tsx', uses: /copyMenu\(memoryCommands\(/ },
  'keys (toolbar)': { file: 'views/KeysView.tsx', uses: /copyMenu\(keysCommands\(/ },
  'keys (a key)': { file: 'views/KeysView.tsx', uses: /copySubmenu\(cmds\)/ },
  cloud: { file: 'components/cloud/Header.tsx', uses: /copyMenu\(cloudCommands\(\)\)/ },
  'cloud (not linked)': { file: 'views/CloudView.tsx', uses: /copyMenu\(cloudCommands\(\)\)/ },
  activity: { file: 'views/ActivityView.tsx', uses: /copyCommand\(/ }
}

describe('§13.6: every noun page has Copy as Command', () => {
  for (const [page, { file, uses }] of Object.entries(PAGES)) {
    it(page, () => expect(read(file)).toMatch(uses))
  }

  it('a menu that carries the submenu copies the chosen row before its own actions', () => {
    for (const f of ['views/WorkflowsView.tsx', 'views/KeysView.tsx']) expect(read(f)).toMatch(/if \(copyChosen\(cmds, id\)\) return/)
  })

  it('the board\'s move, assign and start work go through the command layer (cmd), not the per-channel facade', () => {
    const board = read('views/BoardView.tsx')
    const inspector = read('components/board/TaskInspector.tsx')
    for (const src of [board, inspector]) {
      expect(src).not.toMatch(/hive\.tasks\.(assign|start|update)\(/)
      expect(src).toMatch(/cmd\('task assign'/)
      expect(src).toMatch(/cmd\('task update'/)
    }
    expect(inspector).toMatch(/cmd\('task start'/)
  })
})

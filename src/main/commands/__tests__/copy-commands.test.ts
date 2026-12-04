/**
 * CLI-FIRST.md §13.6 acceptance 4: the "Copy as Command" lines of the Tasks, Agents, Workflows, Memory, Keys and Cloud
 * pages (renderer lib/copyCommands.ts) are real commands: each parses back to the args the window sends, and from a
 * paired terminal (founder/cli) it reaches the same handler with the same request (or, founder-only, a Mac card).
 */
import { describe, expect, it } from 'vitest'
import { FOUNDER_CLI, FOUNDER_UI, type Caller } from '../../../shared/commands/types'
import { parseArgv } from '../../../shared/commands/argv'
import { byPath, channelOf } from '../../../shared/commands/registry'
import { agentCommands, boardCommands, cloudCommands, commandLines, keysCommands, memoryCommands, taskCommands, workflowCommands, type CopyCmd } from '../../../renderer/src/lib/copyLines'
import { CO_A, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })

/** zsh's reading of a line made of bare and single-quoted words */
function shellSplit(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let has = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (c === "'") {
      const j = line.indexOf("'", i + 1)
      cur += line.slice(i + 1, j)
      i = j
      has = true
    } else if (c === '\\') {
      cur += line[++i]
      has = true
    } else if (c === ' ') {
      if (has) out.push(cur)
      cur = ''
      has = false
    } else {
      cur += c
      has = true
    }
  }
  if (has) out.push(cur)
  return out
}

const PAGES: Record<string, CopyCmd[]> = {
  tasks: [...taskCommands({ id: 'task_other', status: 'todo', agentId: 'agent_1' }), ...boardCommands(CO_A)],
  agents: [...agentCommands(CO_A, { id: 'agent_1' }), ...agentCommands(CO_A, { id: 'agent_1', paused: true })],
  workflows: workflowCommands(CO_A, { id: 'wf_acme' }),
  memory: memoryCommands(CO_A),
  keys: [...keysCommands(CO_A, 'STRIPE_KEY'), ...keysCommands(null, 'SHARED_KEY')],
  cloud: cloudCommands()
}

describe('every noun page has Copy as Command lines', () => {
  it('each page lists registry commands of its own noun, and each line parses back to the same args', () => {
    const nouns: Record<string, string[]> = { tasks: ['task'], agents: ['agent'], workflows: ['workflow'], memory: ['memory'], keys: ['keys', 'connection'], cloud: ['cloud'] }
    for (const [page, cmds] of Object.entries(PAGES)) {
      expect(cmds.length, page).toBeGreaterThan(0)
      for (const c of cmds) {
        const spec = byPath(c.path)
        expect(spec, c.path).toBeTruthy()
        expect(nouns[page]).toContain(spec!.path[0])
      }
      for (const [i, line] of commandLines(cmds).entries()) {
        const words = shellSplit(line)
        expect(words[0]).toBe('principia')
        const parsed = parseArgv(words.slice(1))
        expect(parsed.envelope.command, line).toEqual(byPath(cmds[i]!.path)!.path)
        expect(parsed.envelope.args, line).toEqual(cmds[i]!.args)
      }
    }
  })

  it('the task lines are the board\'s actions: move, assign, start work', () => {
    expect(PAGES.tasks!.map((c) => c.path)).toEqual(expect.arrayContaining(['task update', 'task assign', 'task start']))
  })

  it('keys set never carries a value (it is read from stdin)', () => {
    for (const line of commandLines(keysCommands(CO_A, 'STRIPE_KEY'))) expect(line).not.toMatch(/--value/)
  })
})

d('pasted into a paired terminal, a line does what the window does', () => {
  it('the same channel gets the same request from founder/cli as from the window (founder-only: a card)', async () => {
    for (const cmds of Object.values(PAGES)) {
      for (const c of cmds) {
        const spec = byPath(c.path)!
        const channel = channelOf(spec)
        if (!channel) continue
        const f = makeFixture()
        const line = commandLines([c])[0]!
        const env = parseArgv(shellSplit(line).slice(1)).envelope
        // `keys set` reads the value from stdin (src/cli): the CLI adds it to the args, the window has it in its form
        const stdin = c.path === 'keys set' ? { value: 'sk_from_stdin' } : {}
        const cli = await f.layer.call({ ...env, args: { ...(env.args as object), ...stdin }, v: 1 }, as(FOUNDER_CLI))
        const ui = await f.layer.call({ v: 1, command: [...spec.path], args: { ...c.args, ...stdin } }, as(FOUNDER_UI))
        expect(ui.ok, `${line}: ${JSON.stringify(ui)}`).toBe(true)
        expect(cli.ok, `${line}: ${JSON.stringify(cli)}`).toBe(true)
        const calls = f.calls.filter((x) => x.channel === channel)
        if (cli.ok && 'status' in cli && cli.status === 'waiting_for_you') {
          // a founder-only write from a terminal waits for the founder's card; the window ran it
          expect(calls).toHaveLength(1)
          expect(cli.approval?.askId, line).toBeTruthy()
          continue
        }
        expect(calls, line).toHaveLength(2)
        expect(calls[0]!.req, line).toEqual(calls[1]!.req)
      }
    }
  })
})

/**
 * QA pass 2 of the UI phase (CLI-FIRST.md §13.6 / §13.6.1), open bugs as it.fails. Found in a built, isolated instance
 * (temp HIVE_USER_DATA, driven through the renderer's DevTools protocol, and the real `principia` CLI run from shell
 * terminals the businesses started, i.e. with real session tokens). Each it.fails passes once the bug is fixed; flip it
 * to `it` then.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CO_A, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const MAIN = join(__dirname, '..', '..')
const RENDERER = join(MAIN, '..', 'renderer', 'src')

d('§13.6 acceptance 3: every window action that changes data is in activity list as founder/ui', () => {
  // live: window.hive.company.reorder({ids:[…]}) (drag a business in the rail) changed the order and wrote no cmd_audit
  // row. CommandLayer.ui() only audits channels that map to a registry command (`byChannel(channel)`); every UI_ONLY
  // channel is treated as a read. UI_ONLY writes include company:reorder, company:setLogo, departments:reorder,
  // sessions:saveImage, linear:connect/sync/disconnect and the whole guided onboarding (onboarding:launch creates a
  // business with departments, agents and tasks: the founder's first business never shows in Activity).
  it.fails('a UI_ONLY write (company:reorder) through the facade writes an audit row', async () => {
    const f = makeFixture()
    await f.layer.ui('company:reorder', { ids: [CO_A] }, () => [])
    expect(f.audit.list().map((r) => r.callerId)).toEqual(['founder/ui'])
  })
  it.fails('onboarding:launch (creates a business) through the facade writes an audit row', async () => {
    const f = makeFixture()
    await f.layer.ui('onboarding:launch', { id: 'ob_1' }, () => ({ companyId: CO_A }))
    expect(f.audit.list()).toHaveLength(1)
  })
})

describe('§13.6.1 Copy as Command: `terminal send` works on a shell terminal', () => {
  // live: an agent in a shell terminal ran `principia browser cookies clear` (or the same tool over `principia mcp`):
  // waiting_for_you, exit 3, as designed. The approval's Ask hangs on that session. From then on, for as long as the
  // card waits (30 min by default), every `terminal send` into that terminal answers
  //   conflict: This terminal is asking something (a permission or a question): it is the founder's to answer
  // for the founder too (cmd:run as founder/ui, and the "terminal send" line Copy as Command gives for a shell terminal).
  // The terminal is not prompting: the CLI already exited. wire.ts openAsksOf counts every open Ask of the session,
  // including kind 'command' (approval cards), instead of only the prompts typing could answer.
  it.fails('openAsksOf (the terminal send guard) does not count command approval cards', () => {
    const src = readFileSync(join(MAIN, 'commands', 'wire.ts'), 'utf8')
    const line = src.split('\n').find((l) => l.includes('openAsksOf:'))!
    expect(line).toMatch(/kind\s*!==\s*'command'|'command'/)
  })
})

describe('§13.6: the window reads the same words as the CLI (stale nouns still on screen)', () => {
  // live: the status bar's needs-you item is labelled "Open Home › Needs you (⌘J jumps to the oldest)". Home is no
  // longer a door (the doors are Chats, Tasks, Projects, Agents, Workflows, Memory, Keys, Cloud; Needs you sits under
  // General).
  it.fails('the status bar does not send the founder to Home', () => {
    expect(readFileSync(join(RENDERER, 'shell', 'StatusBar.tsx'), 'utf8')).not.toMatch(/Home › Needs you/)
  })
  // live: File › "New Session" (⌘N) next to "New Chat" (⌥⌘N), and "Close Session" (⌘W). Session is not a CLI noun
  // (chat / terminal are), and ⌘N vs ⌥⌘N is the duplicated path §13.6 asks to remove.
  it.fails('the File menu says Chat or Terminal, not Session', () => {
    expect(readFileSync(join(MAIN, 'menu.ts'), 'utf8')).not.toMatch(/label: '(New|Close) Session'/)
  })
})

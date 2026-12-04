/**
 * QA of the UI phase (CLI-FIRST.md §13.6 / §13.6.1), open bugs as it.fails. Found in a built, isolated instance
 * (temp HIVE_USER_DATA, driven through the renderer's DevTools protocol and the real `principia` CLI). Each it.fails
 * passes once the bug is fixed; flip it to `it` then.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveView } from '../lib/nav'

const SRC = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf8')
const MAIN = join(__dirname, '..', '..', '..', 'main')

describe('§13.6: the window reads the same words as the CLI', () => {
  it('⇧⌘A opens Activity (menu and keyboard agree)', () => {
    expect(readFileSync(join(MAIN, 'menu.ts'), 'utf8')).toMatch(/label: 'Activity', accelerator: 'Shift\+CmdOrCtrl\+A'/)
  })

  // live: the status bar's "Idle / N working" item still says "Open Chats › Live (⇧⌘A)"; ⇧⌘A now opens Activity
  // (the UI phase moved it from Live Chats), so the hint sends the founder to the wrong page.
  it('the status bar does not promise ⇧⌘A opens Chats › Live', () => {
    expect(read('shell/StatusBar.tsx')).not.toContain('Live (⇧⌘A)')
  })

  // live: File › "Add Repository…" (⌘O) and Projects › "Add Project…" (⌘O) are the same action under two nouns;
  // Settings › This company › General has "Open Knowledge" next to the Memory door. §13.6.1 says the app menu, ⌘K and
  // the window title read the same words as the sidebar.
  it('the app menu says Project, not Repository', () => {
    expect(readFileSync(join(MAIN, 'menu.ts'), 'utf8')).not.toContain('Add Repository')
  })
  it('company settings open Memory, not Knowledge', () => {
    expect(read('views/PassportView.tsx')).not.toMatch(/>\s*Open Knowledge\s*</)
  })
})

describe('§13.6: removing duplicate paths keeps every way to a card', () => {
  // openApproval(): "anything else opens the Agents hub, which lists every pending card". Before the UI phase the
  // `agents` route fell through to ChatsView; now it renders TeamView (Agents), which renders no ApprovalCard and, with
  // Departments off, only "Turn on departments". A workflow proposal whose session is no longer running (⌘K "Review",
  // a notification, the Ask's Review button) lands on a page without the card.
  it('the fallback route of openApproval is the Agents page', () => {
    const src = read('state/authoring.ts')
    const body = src.slice(src.indexOf('export async function openApproval'))
    expect(body.slice(0, body.indexOf('\n}\n'))).toContain("navigate({ name: 'agents' })")
    expect(resolveView({ name: 'agents' })).toEqual({ name: 'agents' })
    expect(read('App.tsx')).toMatch(/case 'agents':\s*return <TeamView \/>/)
  })
  it('the page openApproval falls back to shows pending approval cards', () => {
    // TeamView mounts NeedsYouCards (in both Departments modes), which renders the ApprovalCards
    const team = read('views/TeamView.tsx')
    expect(team.match(/<NeedsYouCards /g)?.length).toBe(2)
    expect(read('components/agents/NeedsYouCards.tsx')).toContain('<ApprovalCard ')
  })
})

describe('§13.6 acceptance 4: Copy as Command does the same thing', () => {
  // live: right-click a running shell terminal in Chats › Copy as Command › "Send it a message (chat send)" is enabled;
  // `principia chat send s_… 'Your message'` from the paired terminal answers "This chat is not running. Restart it to
  // continue. (conflict)" while the terminal runs. The terminal's command is `terminal send <id> <text> --enter`.
  // fixed: a shell terminal's row is `terminal send <id> <text> --enter`
  it('the session menu offers chat send only where chat send works (not a shell terminal)', () => {
    const src = read('state/store.ts')
    const at = src.indexOf("{ id: 'cmd:send'")
    expect(at).toBeGreaterThan(0)
    const menu = src.slice(Math.max(0, at - 600), at + 200)
    expect(menu).toMatch(/shell|terminal send/)
  })
})

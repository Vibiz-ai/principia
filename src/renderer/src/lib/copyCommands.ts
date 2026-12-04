/**
 * CLI-FIRST.md §13.6 acceptance 4: "Copy as Command" menus. The lines are lib/copyLines.ts (pure); this shows them as
 * a menu (or a submenu of an existing action menu) and puts the chosen line on the clipboard.
 */
import type { NativeMenuItem } from '@shared/ipc'
import { copyCommand } from './cmd'
import type { CopyCmd } from './copyLines'
export * from './copyLines'

/** The rows of a "Copy as Command" submenu (ids `cmd:<id>`), to put in an existing action menu. */
export function copySubmenu(cmds: CopyCmd[]): NativeMenuItem {
  return { label: 'Copy as Command', submenu: cmds.map((c) => ({ id: `cmd:${c.id}`, label: c.label })) }
}

/** The chosen `cmd:<id>` row copied; false when the id is not one of these. */
export function copyChosen(cmds: CopyCmd[], chosen: string | null): boolean {
  const c = chosen?.startsWith('cmd:') ? cmds.find((x) => `cmd:${x.id}` === chosen) : undefined
  if (!c) return false
  void copyCommand(c.path, c.args)
  return true
}

/** A page's "Copy as Command" button: its commands as a menu; the chosen line goes on the clipboard. */
export async function copyMenu(cmds: CopyCmd[]): Promise<void> {
  const { nativeMenu } = await import('./hive')
  const chosen = await nativeMenu(cmds.map((c) => ({ id: `cmd:${c.id}`, label: c.label })))
  copyChosen(cmds, chosen)
}

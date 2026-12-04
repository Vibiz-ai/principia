/**
 * The native confirm of an irreversible window action (Merge…, Remove Worktree…, Disconnect…), never a freeze.
 *
 * On macOS a message box with no parent window is NSAlert runModal: the main thread stops until someone clicks, and
 * every socket call, agent, phone and CLI call hangs with it (and a headless Principia has nobody to click). So:
 *   - a call the command layer already confirmed (an approved card, the founder's `--yes`: CallContext.confirmed) runs
 *     with no second confirm;
 *   - the window's own click gets a sheet on its window;
 *   - anything else gets a sheet on a visible window, or is refused when there is none (never a windowless alert).
 * HIVE_TEST_CONFIRM=yes|no answers it in a dev build (QA through CDP cannot click native dialogs).
 */
import { app, BrowserWindow, dialog, type MessageBoxOptions } from 'electron'
import { HiveError } from '../../shared/errors'
import { currentCall } from '../commands/context'
import { log } from '../log'

export async function nativeConfirm(sender: Electron.WebContents | null | undefined, opts: MessageBoxOptions, tag: string): Promise<boolean> {
  if (currentCall()?.confirmed) return true
  const test = process.env.HIVE_TEST_CONFIRM
  if (!app.isPackaged && (test === 'yes' || test === 'no')) {
    log.info(`${tag}: confirm answered by HIVE_TEST_CONFIRM`, { answer: test, message: opts.message, detail: opts.detail })
    return test === 'yes'
  }
  const own = sender ? BrowserWindow.fromWebContents(sender) : null
  const win =
    (own && !own.isDestroyed() ? own : null) ??
    BrowserWindow.getFocusedWindow() ??
    BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible()) ??
    null
  if (!win) throw new HiveError('confirm_required', `${opts.message ?? 'This'} cannot be undone and there is no Principia window to confirm it in.`)
  const r = await dialog.showMessageBox(win, opts)
  return r.response === 0
}

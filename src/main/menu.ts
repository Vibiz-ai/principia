/** App menu (DESIGN §3.13 / SPEC §5). Items route to ui:command or to main-owned actions. */
import { app, Menu, shell, type MenuItemConstructorOptions } from 'electron'
import type { UiCommand, View } from '../shared/ipc'

export interface MenuActions {
  ui(cmd: UiCommand): void
  hideWindow(): void
  importWorkflow(): void
  togglePause(): void
  paused(): boolean
  dataDir: string
  logsDir: string
}

export function buildAppMenu(a: MenuActions): void {
  const nav = (label: string, view: View, key: string): MenuItemConstructorOptions => ({
    label,
    accelerator: `CmdOrCtrl+${key}`,
    click: () => a.ui({ kind: 'navigate', view })
  })
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Principia',
      submenu: [
        { role: 'about', label: 'About Principia' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => a.ui({ kind: 'openSettings' }) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: 'Hide Principia' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: 'Quit Principia' }
      ]
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Chat in Project…', accelerator: 'CmdOrCtrl+N', click: () => a.ui({ kind: 'newSession' }) },
        { label: 'New Chat', accelerator: 'Alt+CmdOrCtrl+N', click: () => a.ui({ kind: 'newChat' }) },
        { label: 'New Workflow', accelerator: 'Shift+CmdOrCtrl+N', click: () => a.ui({ kind: 'newWorkflow' }) },
        { type: 'separator' },
        { label: 'Add Project…', accelerator: 'CmdOrCtrl+O', click: () => a.ui({ kind: 'addRepo' }) },
        { label: 'Import Workflow…', click: () => a.importWorkflow() },
        { type: 'separator' },
        { label: 'Close Chat', accelerator: 'CmdOrCtrl+W', click: () => a.ui({ kind: 'closeSession' }) },
        { label: 'Close Window', accelerator: 'Shift+CmdOrCtrl+W', click: () => a.hideWindow() }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        // the doors, by CLI noun: the same labels and ⌘1-⌘8 as the sidebar (renderer lib/nav PRIMARY)
        nav('Chats', 'chats', '1'),
        nav('Tasks', 'tasks', '2'),
        nav('Projects', 'projects', '3'),
        nav('Agents', 'agents', '4'),
        nav('Workflows', 'workflows', '5'),
        nav('Memory', 'knowledge', '6'),
        nav('Keys', 'keys', '7'),
        nav('Cloud', 'cloud', '8'),
        { label: 'Activity', accelerator: 'Shift+CmdOrCtrl+A', click: () => a.ui({ kind: 'navigate', view: 'activity' }) },
        { type: 'separator' },
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: () => a.ui({ kind: 'toggleSidebar' }) },
        { label: 'Command Palette', accelerator: 'CmdOrCtrl+K', click: () => a.ui({ kind: 'commandPalette' }) },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => a.ui({ kind: 'zoom', dir: 'in' }) },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => a.ui({ kind: 'zoom', dir: 'out' }) },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => a.ui({ kind: 'zoom', dir: 'reset' }) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged
          ? []
          : ([{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] as MenuItemConstructorOptions[]))
      ]
    },
    {
      label: 'Go',
      submenu: [
        // LIVE.md §6: oldest open ask anywhere
        { label: 'Next Needs You', accelerator: 'CmdOrCtrl+J', click: () => a.ui({ kind: 'nextNeedsYou' }) }
      ]
    },
    {
      label: 'Run',
      submenu: [
        { label: 'Pause All Schedules', type: 'checkbox', checked: a.paused(), click: () => a.togglePause() }
      ]
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Show Data Folder', click: () => void shell.openPath(a.dataDir) },
        { label: 'Show Logs', click: () => void shell.openPath(a.logsDir) }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/** CLI-FIRST.md §11 app and meta (app:*, settings:*, providers:*, updates:*, linear:status, CLI-only). */
import { cmd } from '../define'

export const APP = [
  cmd('status', 'app:status', 'A', '-', 'R', 'Is Principia running, and how'),
  cmd('app info', 'app:info', 'A', '-', 'R', 'Version and paths'),
  cmd('app settings get', 'settings:get', 'H', 'F', 'R', 'Settings'),
  cmd('app settings set', 'settings:update', 'H', 'F', 'W', 'Change settings', { undo: 'app settings set' }),
  cmd('app providers', 'providers:list', 'A', '-', 'R', 'Agent CLIs installed (Claude, Codex, …)'),
  cmd('app providers claude-auth', 'providers:claudeAuth', 'H', 'F', 'R', 'How Claude is signed in'),
  cmd('app providers sign-in', 'providers:claudeSignIn', 'H', 'F', 'W', 'Sign Claude in'),
  cmd('app providers sign-in-wait', 'providers:claudeSignInWait', 'H', 'F', 'R', 'Wait for the Claude sign-in'),
  cmd('app providers sign-in-code', 'providers:claudeSignInCode', 'H', 'F', 'W', 'Give the Claude sign-in code'),
  cmd('app providers sign-in-cancel', 'providers:claudeSignInCancel', 'H', 'F', 'W', 'Cancel the Claude sign-in'),
  cmd('app update state', 'updates:state', 'H', 'F', 'R', 'Is an update ready'),
  cmd('app update check', 'updates:check', 'H', 'F', 'W', 'Check for an update'),
  cmd('app update restart', 'updates:restart', 'H', 'F', 'W', 'Restart into the update'),
  cmd('app linear status', 'linear:status', 'H', 'F', 'R', 'Linear sync state'),
  cmd('open-url', 'app:openExternal', 'H', 'F', 'W', 'Open a URL on the founder\'s screen'),
  cmd('agent-context', '@agent-context', 'A', '-', 'R', 'Exactly what this caller may run')
]

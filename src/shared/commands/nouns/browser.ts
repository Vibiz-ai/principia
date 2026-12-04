/** CLI-FIRST.md §11 browser (browser:*): the window's channels. The tool ops (snapshot, click, eval, pdf, …) are in nouns/extras.ts. */
import { cmd } from '../define'

export const BROWSER = [
  cmd('browser state', 'browser:state', 'A', 'B', 'R', 'The browser\'s tabs and page'),
  cmd('browser scopes', 'browser:scopes', 'A', 'B', 'R', 'Browser profiles per business'),
  cmd('browser goto', 'browser:navigate', 'A', 'M', 'W', 'Open a URL in the browser'),
  cmd('browser nav', 'browser:nav', 'A', 'M', 'W', 'Back, forward or reload'),
  cmd('browser tab', 'browser:tab', 'A', 'M', 'W', 'New, close or select a tab'),
  cmd('browser takeover', 'browser:takeover', 'H', 'F', 'W', 'Take the browser over from an agent'),
  cmd('browser clear', 'browser:clear', 'H', 'F', 'X:delete', 'Clear the browser\'s data')
]

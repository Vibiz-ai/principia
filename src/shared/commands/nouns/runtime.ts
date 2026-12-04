/**
 * CLI-FIRST.md §11 app and meta, runtime rows (§13.3): backups and restore, the wake-up of interrupted sessions, and
 * where sessions are held. `serve` and `serve service install|status|uninstall` are the CLI's own (src/cli/serve.ts):
 * they start or install Principia, so they never reach it.
 */
import { cmd, LIST } from '../define'

export const RUNTIME = [
  cmd('backup list', '@backup.list', 'H', 'F', 'R', 'Backups of Principia\'s data (hourly, kept 24 + 14 daily), newest first', {
    list: LIST,
    examples: ['principia backup list --json']
  }),
  cmd('backup create', '@backup.create', 'H', 'F', 'W', 'Take a backup now', {
    flags: [{ name: 'note', type: 'string', description: 'A note kept with the backup' }],
    examples: ['principia backup create --note "before the big import"']
  }),
  cmd('backup verify', '@backup.verify', 'H', 'F', 'R', 'Check every copy in a backup (integrity_check)', { positional: ['id'] }),
  cmd('backup restore', '@backup.restore', 'H', 'F', 'X:delete', 'Restart Principia into a backup (what is there now is kept as a pre-restore backup)', {
    positional: ['id'],
    examples: ['principia backup restore bk_20261204-100000-ab12 --yes'],
    notes: ['Principia restarts. Sessions that were running in the backup are not brought back.']
  }),
  cmd('serve restore status', '@serve.restore.status', 'H', 'F', 'R', 'Sessions waiting to come back after a restart or crash'),
  cmd('serve restore pause', '@serve.restore.pause', 'H', 'F', 'W', 'Stop bringing interrupted sessions back (holds across restarts)'),
  cmd('serve restore resume', '@serve.restore.resume', 'H', 'F', 'W', 'Bring interrupted sessions back again (2 at a time, 5 s apart)'),
  cmd('daemon status', '@daemon.status', 'H', 'F', 'R', 'Where sessions run, which are live, and what comes back after a restart')
]

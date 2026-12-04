/** CLI-FIRST.md §11 activity (cmd_audit) and request (idempotency, §6). */
import { cmd, LIST } from '../define'

export const ACTIVITY = [
  cmd('activity list', '@activity.list', 'A', 'M', 'R', 'Every command run, with who ran it', { list: LIST }),
  cmd('activity show', '@activity.show', 'A', 'M', 'R', 'One recorded command', { positional: ['id'] }),
  cmd('activity undo', '@activity.undo', 'H', 'F', 'W', 'Undo a recorded command when it can be undone', { positional: ['id'] }),
  cmd('request show', '@request.show', 'A', 'M', 'R', 'The recorded outcome of a request id', { positional: ['id'], idKinds: { id: 'request' } })
]

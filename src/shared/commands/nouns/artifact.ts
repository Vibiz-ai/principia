/** CLI-FIRST.md §11 artifact (artifacts:*). */
import { cmd, LIST } from '../define'

export const ARTIFACT = [
  cmd('artifact list', 'artifacts:list', 'A', 'B', 'R', 'Files agents made', { list: LIST }),
  cmd('artifact peek', 'artifacts:peek', 'A', 'B', 'R', 'Read an artifact (bounded)', { positional: ['id'] }),
  cmd('artifact trash', 'artifacts:trash', 'A', 'B', 'X:delete', 'Move an artifact to the Trash', { positional: ['id'] })
]

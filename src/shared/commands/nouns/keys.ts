/** CLI-FIRST.md §11 keys (secrets:*: names only, never values) and connection (connections:*, gateway:*). */
import { cmd, LIST } from '../define'

export const KEYS = [
  cmd('keys list', 'secrets:list', 'A', 'B', 'R', 'Key names of a business (never values)', { list: LIST }),
  cmd('keys set', 'secrets:set', 'H', 'F', 'W', 'Save a key (the value comes from stdin, never a flag)', {
    positional: ['name'],
    examples: ['printf %s "$STRIPE_KEY" | principia keys set STRIPE_KEY --business Acme']
  }),
  cmd('keys import-env', 'secrets:importEnv', 'H', 'F', 'W', 'Import keys from a .env file'),
  cmd('keys move', 'secrets:move', 'H', 'F', 'X:use_key', 'Move a key to another business'),
  cmd('keys remove', 'secrets:remove', 'H', 'F', 'X:delete', 'Remove a key')
]

export const CONNECTION = [
  cmd('connection list', 'connections:list', 'A', 'B', 'R', 'Connected services', { list: LIST }),
  cmd('connection show', 'connections:get', 'A', 'B', 'R', 'One connection'),
  cmd('connection usage', 'connections:usage', 'A', 'B', 'R', 'Where a connection is used'),
  cmd('connection sources', 'connections:sources', 'A', 'B', 'R', 'Where a connection can come from'),
  cmd('connection key-tools', 'connections:keyTools', 'A', 'B', 'R', 'Tools a key gives agents'),
  cmd('connection connect-key', 'connections:connectKey', 'H', 'F', 'W', 'Connect a service with a key'),
  cmd('connection sign-in', 'connections:signIn', 'H', 'F', 'W', 'Connect a service by signing in'),
  cmd('connection settings', 'connections:settings', 'H', 'F', 'W', 'Change a connection\'s settings'),
  cmd('connection choose', 'connections:choose', 'H', 'F', 'W', 'Choose which connection a business uses'),
  cmd('connection confirm', 'connections:confirm', 'H', 'F', 'W', 'Confirm a connection'),
  cmd('connection reuse', 'connections:reuse', 'H', 'F', 'X:use_key', 'Reuse a connection from another business'),
  cmd('connection disconnect', 'connections:disconnect', 'H', 'F', 'X:delete', 'Disconnect a service'),
  cmd('connection gateway list', 'gateway:list', 'A', 'B', 'R', 'Gateway connections'),
  cmd('connection gateway save', 'gateway:save', 'H', 'F', 'W', 'Save a gateway connection'),
  cmd('connection gateway remove', 'gateway:remove', 'H', 'F', 'W', 'Remove a gateway connection'),
  cmd('connection gateway test', 'gateway:test', 'H', 'F', 'W', 'Test a gateway connection'),
  cmd('connection gateway connect', 'gateway:connect', 'H', 'F', 'W', 'Connect through the gateway'),
  cmd('connection gateway disconnect', 'gateway:disconnect', 'H', 'F', 'W', 'Disconnect from the gateway')
]

/**
 * CLI-FIRST.md §10: the command layer's schema. Major changes when a command is removed or renamed or a required arg
 * changes; minor on additions. The CLI, the app and the cloud runtime compare it (§2 step 1).
 */
export const COMMAND_SCHEMA = { major: 1, minor: 1 } as const
export const COMMAND_SCHEMA_STRING = `${COMMAND_SCHEMA.major}.${COMMAND_SCHEMA.minor}`

/** '1.0' -> { major: 1, minor: 0 }; null when it does not parse. */
export function parseSchema(s: string | null | undefined): { major: number; minor: number } | null {
  const m = /^(\d+)\.(\d+)$/.exec(s?.trim() ?? '')
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null
}

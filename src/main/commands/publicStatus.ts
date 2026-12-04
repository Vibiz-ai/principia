/**
 * CLI-FIRST.md §13.3: `principia status` from a terminal with no token (`principia serve`, `serve service status`, a
 * terminal not paired yet) learns only that Principia runs: its version, schema, pid and whether it is headless.
 * Nothing about businesses, sessions or data; everything else still needs a token. The socket is 0600 in a 0700
 * folder, so only this Mac user reaches it at all.
 */
import type { CallResult } from '../../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../../shared/commands/version'

export function isPublicStatus(command: unknown): boolean {
  if (typeof command === 'string') return command === 'status'
  return Array.isArray(command) && command.length === 1 && command[0] === 'status'
}

export function publicStatus(o: { appVersion: string; headless: boolean; peerCheck: string; pid?: number }): CallResult {
  return {
    ok: true,
    result: { running: true, app: o.appVersion, schemaVersion: COMMAND_SCHEMA_STRING, pid: o.pid ?? process.pid, headless: o.headless, peerCheck: o.peerCheck, paired: false, hint: 'Run principia inside a Principia session, or pair this terminal, for everything else.' },
    meta: { command: 'status', requestId: null, caller: 'anonymous', schema: COMMAND_SCHEMA_STRING }
  }
}

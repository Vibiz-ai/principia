/**
 * Moving one routine from v1 to v2 (`import.routine`). A routine fires in exactly one place, so the move is:
 *
 *   1. read the schedule from hive.db (read-only) and build its v2 routine; refuse if a human decision is still open
 *      (an override of the blocked field clears it) or if v1 fires within `guardSec` (no slot may straddle the move)
 *   2. create the routine in v2, enabled, with importedFrom = the v1 id and lastRunAt = v1's last fire (so the
 *      run_once catch-up does not repeat a slot v1 already ran). If v2 already has a routine imported from this id
 *      (a retried move), reuse it: the operation is idempotent
 *   3. disable the schedule in v1 through v1's own CLI (`disableInV1`, supplied by the caller: see disableV1Schedule)
 *   4. read hive.db again (read-only) and check v1 really shows it disabled
 *   If 3 or 4 fails, the v2 routine is disabled again before the error is thrown, so it never fires in both places.
 *
 * This module never writes hive.db and never runs the v1 CLI itself.
 */
import { readFileSync } from 'node:fs'
import type { AgentCli, Routine, RoutineTrigger } from '@principia/protocol'
import { buildImport, type PlanOptions, type RoutineInputDraft } from './plan.ts'
import { readV1ScheduleState } from './v1.ts'
import type { BlockerField } from './workflow.ts'

export interface MoveOverrides {
  prompt?: string
  trigger?: RoutineTrigger
  cli?: AgentCli
  model?: string
}

/**
 * Overrides from `principia-import move` flags: --prompt TEXT or --prompt-file PATH, --cron EXPR with --tz ZONE,
 * --cli, --model. Throws on an incomplete trigger or an unknown CLI.
 */
export function moveOverrides(opts: Record<string, string | undefined>, readFile: (p: string) => string = (p) => readFileSync(p, 'utf8')): MoveOverrides {
  const o: MoveOverrides = {}
  if (opts['prompt-file']) o.prompt = readFile(opts['prompt-file'])
  else if (opts.prompt) o.prompt = opts.prompt
  if (opts.cron || opts.tz) {
    if (!opts.cron || !opts.tz) throw new Error('--cron and --tz go together')
    o.trigger = { kind: 'cron', cron: opts.cron, tz: opts.tz }
  }
  if (opts.cli) {
    if (opts.cli !== 'claude' && opts.cli !== 'codex') throw new Error('--cli is claude or codex')
    o.cli = opts.cli
  }
  if (opts.model) o.model = opts.model
  return o
}

export interface MoveRequest {
  hiveDbPath: string
  v1ScheduleId: string
  /** the v2 project it goes to (the owner's choice; clears a 'project' blocker) */
  projectId: string
  overrides?: MoveOverrides
  /** refuse when v1's next fire is closer than this (default 120 s) */
  guardSec?: number
  planOptions?: PlanOptions
}

/** What principiad provides: its own routine store, and a way to run v1's CLI where v1 lives. */
export interface MovePorts {
  /** the v2 routine already imported from this v1 schedule, if any */
  findImported(v1ScheduleId: string): Promise<Routine | null>
  createRoutine(input: RoutineInputDraft & { projectId: string; importedFrom: { v1ScheduleId: string; importedAt: string }; lastRunAt: string | null }): Promise<Routine>
  setRoutineEnabled(routineId: string, enabled: boolean): Promise<Routine>
  /** disables the schedule in v1 (e.g. disableV1Schedule with a runner on the machine v1 runs on) */
  disableInV1(v1ScheduleId: string): Promise<void>
  now?(): Date
}

export type MoveErrorCode = 'not_found' | 'needs_human' | 'disabled_in_v1' | 'too_close_to_fire' | 'v1_disable_failed'
export class MoveError extends Error {
  readonly code: MoveErrorCode
  readonly retryable: boolean
  constructor(code: MoveErrorCode, message: string, retryable = false) {
    super(message)
    this.name = 'MoveError'
    this.code = code
    this.retryable = retryable
  }
}

export async function moveRoutine(req: MoveRequest, ports: MovePorts): Promise<{ routine: Routine; v1Disabled: true }> {
  const now = ports.now?.() ?? new Date()
  const guardMs = (req.guardSec ?? 120) * 1000
  const state = readV1ScheduleState(req.hiveDbPath, req.v1ScheduleId)
  if (!state) throw new MoveError('not_found', `v1 schedule ${req.v1ScheduleId} not found`)

  const existing = await ports.findImported(req.v1ScheduleId)
  if (existing && !state.enabled) {
    // a finished move (or one whose v1 step already happened): make sure v2 is the one place it fires
    const routine = existing.enabled ? existing : await ports.setRoutineEnabled(existing.id, true)
    return { routine, v1Disabled: true }
  }
  if (!state.enabled) throw new MoveError('disabled_in_v1', 'the schedule is disabled in v1; enable it there or create the routine by hand')
  if (state.nextFireAt) {
    const dt = Date.parse(state.nextFireAt) - now.getTime()
    if (dt > -guardMs && dt < guardMs) throw new MoveError('too_close_to_fire', `v1 fires it at ${state.nextFireAt}; try again after that`, true)
  }

  let routine = existing
  if (!routine) {
    const draft = buildImport(req.hiveDbPath, { ...req.planOptions, now }).routines.find((r) => r.v1ScheduleId === req.v1ScheduleId)
    if (!draft) throw new MoveError('not_found', `v1 schedule ${req.v1ScheduleId} not found`)
    const o = req.overrides ?? {}
    const cleared = new Set<BlockerField>(['project', ...(['prompt', 'trigger', 'cli'] as const).filter((f) => o[f] !== undefined)])
    const open = draft.blockers.filter((b) => !cleared.has(b.field))
    if (open.length) throw new MoveError('needs_human', `needs a decision first: ${open.map((b) => `[${b.field}] ${b.message}`).join('; ')}`)
    const base = draft.input
    const trigger = o.trigger ?? base?.trigger
    const prompt = o.prompt ?? base?.prompt
    if (!trigger || !prompt) throw new MoveError('needs_human', 'no trigger or prompt could be built: pass them as overrides')
    const input: RoutineInputDraft = {
      ...(base ?? { name: draft.name, missedPolicy: 'run_once', overlapPolicy: 'skip', worktree: true, enabled: true, cli: 'claude' }),
      trigger,
      prompt,
      cli: o.cli ?? base?.cli ?? 'claude',
      ...(o.model ?? base?.model ? { model: o.model ?? base?.model } : {}),
      enabled: true,
    } as RoutineInputDraft
    routine = await ports.createRoutine({
      ...input,
      projectId: req.projectId,
      importedFrom: { v1ScheduleId: req.v1ScheduleId, importedAt: now.toISOString() },
      lastRunAt: state.lastFireAt,
    })
  } else if (!routine.enabled) {
    routine = await ports.setRoutineEnabled(routine.id, true)
  }

  try {
    await ports.disableInV1(req.v1ScheduleId)
    const after = readV1ScheduleState(req.hiveDbPath, req.v1ScheduleId)
    if (!after || after.enabled) throw new Error('v1 still shows the schedule enabled')
  } catch (e) {
    await ports.setRoutineEnabled(routine.id, false)
    throw new MoveError('v1_disable_failed', `could not disable it in v1 (${(e as Error).message}); the v2 routine was disabled again`, true)
  }
  return { routine, v1Disabled: true }
}

/**
 * v1's own command to turn a schedule off (origin/main src/shared/commands/nouns/workflow.ts: `workflow schedule
 * enable` -> schedules:setEnabled {id, enabled}; audience H = the founder's CLI only). `bin` is v1's launcher, which v1
 * writes at startup to `<userData>/run/bin/principia` (userData = ~/Library/Application Support/Hive on the Mac).
 */
export function v1DisableArgv(v1ScheduleId: string, bin = 'principia'): string[] {
  return [bin, 'workflow', 'schedule', 'enable', '--id', v1ScheduleId, '--enabled', 'false', '--json']
}

export interface CommandRunner {
  (argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }>
}

/**
 * Disables one v1 schedule through v1's CLI: the importer's only write to v1, used only by `import.routine`. The caller
 * supplies the runner (it must run on the machine where v1 runs, with the founder's CLI login); this package never
 * spawns it on its own.
 */
export async function disableV1Schedule(v1ScheduleId: string, run: CommandRunner, opts: { bin?: string } = {}): Promise<void> {
  const r = await run(v1DisableArgv(v1ScheduleId, opts.bin))
  if (r.code !== 0) throw new Error(`v1 CLI exited ${r.code}: ${r.stderr.trim().slice(0, 300) || r.stdout.trim().slice(0, 300)}`)
}

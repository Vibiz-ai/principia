# @principia/importer

Reads Principia v1's `hive.db` **read-only** and plans the move to v2. Library exports used by principiad:
`plan` (the protocol `ImportPlan` for `import.plan`), `buildImport` (every draft and the review list),
`moveRoutine` (the body of `import.routine`), and `disableV1Schedule`.

```sh
node packages/importer/src/cli.ts "$HOME/Library/Application Support/Hive/hive.db"            # human summary
node packages/importer/src/cli.ts <hive.db> --json --path-map /Users/me/Projects=/home/me/projects  # full plan
```

## Read-only

The file is opened with `DatabaseSync(path, { readOnly: true })` plus `PRAGMA query_only = ON`. A missing file is an
error (read-only mode never creates one). Secret tables are read by name and label only: the `cipher` and `masked`
columns are never selected, so no value or mask can reach the plan, the logs or the summary. Secret values move in a
separate, explicit step that is not part of this package.

## What maps to what

| v1 | v2 | Needs a human when |
|---|---|---|
| `schedules` (cron + tz) | routine draft (`routine.create` args minus `projectId`), `missedPolicy: run_once`, `overlapPolicy: skip`, `worktree: true` | no tz; invalid cron; a one-off `at` still in the future; profile not claude/codex; workflow gone; a room step; workflow spans several projects |
| `schedules` disabled in v1, or a past one-off | skipped (draft kept, can still be moved on request) | |
| `workflows` used by a schedule | the routine's prompt: nodes in dependency order as numbered steps; `{{inputs.x}}` filled from the schedule (repo inputs become the repo name and path), `{{node.output}}` becomes "the result of step N"; shell/wait/check/notify become instructions; node timeouts sum to `limits.wallTimeMin` | room steps (multi-agent debate has no v2 equivalent; a one-agent draft is offered) |
| `workflows` no schedule runs | skipped (v2 has no workflow library) | |
| `company_passports` | one project per live company (slug from the v1 slug or name) | the company has no repo, or several |
| `company_repos` → `repos.path` | the project's `repoPath`, rewritten with `--path-map` (v1 paths are the Mac's) | |
| repos in no company | a project of their own only if a schedule or agent uses them; else skipped | |
| `company_secrets` | env key **names** on the company's project | |
| shared `secrets` | env key names | always: choose which projects get each |
| `company_agents` | agent presets, written as an "Agents" section of the project's `NOTES.md`; a schedule in v1 `task` mode bound to an agent starts its prompt with that agent's instructions | |

Lossy-but-workable conversions are warnings (a reviewer step becomes a self-check, Slack notify becomes the inbox
report, v1's push-branch guard is not enforced, mixed claude/codex steps run in one agent, paths outside any repo).

## Moving one routine (`import.routine`)

A routine fires in exactly one place. `moveRoutine(req, ports)`:

1. Reads the schedule's state from hive.db (read-only). Refuses if it is unknown, disabled in v1, or if v1's
   `next_fire_at` is within `guardSec` (default 120 s) of now, so no slot can straddle the move (retryable).
2. If v2 already has a routine with `importedFrom.v1ScheduleId` = this id, it is reused (a retried move); otherwise
   the draft is built and refused while a blocker is open. Each blocker names a field (`prompt`, `trigger`, `cli`,
   `project`); an override of that field clears it, and `projectId` (the owner's choice) always clears `project`.
3. Creates the routine in v2 **enabled**, with `importedFrom` and `lastRunAt` = v1's `last_fire_at` (so the run_once
   catch-up does not repeat a slot v1 already ran).
4. Disables the schedule in v1 through `ports.disableInV1` (v1's own CLI, below).
5. Re-reads hive.db read-only and checks it really shows `enabled = 0`.
6. If 4 or 5 fails, the v2 routine is disabled again before the error (`v1_disable_failed`, retryable), so the
   routine never runs in both places; a retry reuses the routine and finishes the move.

The v2 store is reached only through `MovePorts` (`findImported`, `createRoutine`, `setRoutineEnabled`), which
principiad implements. This package never writes hive.db and never runs the v1 CLI by itself.

### The v1 toggle command (documented, not run)

v1 (origin/main `src/shared/commands/nouns/workflow.ts`) has:

```sh
principia workflow schedule enable --id <scheduleId> --enabled false --json
```

`workflow schedule enable` maps to `schedules:setEnabled {id, enabled}` (founder audience: the owner's CLI login, not an
agent token). `--enabled false` parses to the boolean `false` (v1 `shared/commands/argv.ts`). The launcher is written
by v1 at startup to `<userData>/run/bin/principia` (on the Mac: `~/Library/Application Support/Hive/run/bin/principia`)
and talks to v1 over its local socket, so it must run on the Mac where v1 runs and while v1 is running.
`v1DisableArgv(id, bin)` builds exactly this argv; `disableV1Schedule(id, runner, { bin })` runs it through a runner
the caller supplies and fails on a non-zero exit.

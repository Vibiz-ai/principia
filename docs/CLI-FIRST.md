# Principia, CLI-first (one command layer)

Status: approved design; built on branch `feat/cli-first`: the Foundation (§13.1), the CLI (§13.2, the packaged
app's `principia` included), the Runtime (§13.3, minus Web Push; the session daemon on `feat/session-daemon`,
§13.3.2), the Business layer (§13.4,
with approval pushes to the iPhone app), the Extras (§13.5) and the UI phase (§13.6), plus the founder-token decision
(§3.3: every write from the founder's paired terminal waits for a tap). §13.1.1, §13.2.1, §13.3.1, §13.3.2, §13.4.1,
§13.5.1 and §13.6.1 say where each differs from the design and why; **Not yet** (§13.7) lists what is left. This doc wins on the command layer; CONTRACT.md still
wins on the IPC types it describes. If code and this doc disagree, fix one of them in the same commit.

Principia is a business IDE: businesses with their own keys, memory, agents, board, Forum, Slack, connections, autopilot
and a phone app, that also does code work fully (projects, worktrees, terminals, diffs, PRs). This doc makes one
**command layer** the infrastructure of all of it, the way Orca's runtime sits under `orca` (studied:
`/Applications/Orca.app/Contents/Resources/bin/orca`, `orca agent-context --json` = `{schemaVersion, commandCount,
commands[{command, path, aliases, summary, usage, flags, positionalArgs, examples, notes}]}`, `--retry-request` +
`request-show`, `terminal read/wait`, `serve` + `serve service install`, `terminal-daemon`, `skills get`).

Out of scope (do not build): Jira, Linear agent commands, speech/voice dictation. The `linear:*` channels stay as they
are, founder-only, and get no agent commands.

---

## 1. Architecture

```
                     ┌───────────── thin clients ─────────────────────────────────────────────┐
  Mac UI (renderer)  principia CLI   MCP tools (generated)   Phone API   Slack runs   Cloud chats
   Electron IPC      unix socket     `principia mcp` stdio   HTTPS/WS    (in-process) (hostedMcp → Mac)
        │                 │                  │                  │            │             │
        └─────────────────┴──────────┬───────┴──────────────────┴────────────┴─────────────┘
                                     ▼
                     src/main/commands/dispatch.ts   ONE call path
     caller → audience → args (zod) → scope → rate → idempotency → limits → approval → handler
                                     → bounded output → audit → envelope
                                     ▼
                     the existing handlers (src/main/handlers/*, chat/wire, remote/wire, browser/wire,
                     author broker, hq.ts, taskTools, forum service), reached through invokeLocal()
                                     ▼
                     hive.db (+ backups) · session daemon · engine · cloud link
```

Rules:

1. **One registry.** `src/shared/commands/registry.ts` lists every command once. It is built from the typed IPC surface
   (`InvokeMap` in `src/shared/ipc.ts` and its extensions `PlansInvokeMap`, `ChatInvokeMap`, `RemoteInvokeMap`,
   `BrowserInvokeMap`, `UpdatesInvokeMap`: 397 channels today) and the zod schemas in `src/main/ipcSchemas.ts`
   (`REQUEST_SCHEMAS`, which already composes `CLOUD_/PLANS_/CHAT_/REMOTE_/BROWSER_REQUEST_SCHEMAS`). A compile-time check,
   modeled on the `_exhaustive` check under `INVOKE_CHANNELS`, fails the build when a channel is neither mapped to a
   command nor listed in `UI_ONLY` with a reason.
2. **One call path.** Every client ends in `dispatch()`. The renderer's Electron IPC (`handle()` in `src/main/ipc.ts`)
   is re-pointed at it with the caller `founder/ui`; the Phone API (`src/main/remote/api.ts`, which already calls the
   desktop handlers through a fixed `PHONE_CHANNELS` list) calls it with `founder/phone`; the CLI socket, the generated
   MCP server, Slack runs and cloud chats call it with their token's caller.
3. **Handlers stay.** No handler logic moves in the foundation. A command is a typed adapter: argv/MCP args →
   `InvokeReq<C>` → `invokeLocal(channel, req)` (it already validates with `parseRequest`). Commands that are not one
   channel (`wait`, `watch`, `business show`, `chat result`, the browser tool ops) are **composite** commands with a
   function in `src/main/commands/composite/`.
4. **Logic has one copy.** MCP tools (`hq_*`, `task_*`, `forum_*`, `hive_*`, `slack_*`, `company_*`,
   `connections_list`, `principia_*`, `browser_*`) become generated from the registry (§10). Their current bodies
   (hq.ts, taskTools.ts, forum service, author broker, browser tools.ts) are called only through registry commands.

### 1.1 Files (new unless marked)

| Path | What |
| --- | --- |
| `src/shared/commands/types.ts` | `CommandSpec`, `Caller`, `Audience`, `Scope`, `Risk`, `ApprovalKind`, `CallEnvelope`, `CallResult`, exit codes |
| `src/shared/commands/version.ts` | `COMMAND_SCHEMA = { major: 1, minor: 0 }` |
| `src/shared/commands/nouns/<noun>.ts` | the specs of one noun (business, agent, chat, task, project, worktree, terminal, workflow, memory, keys, connection, browser, search, spend, cloud, artifact, ask, activity, forum, slack, app, meta) |
| `src/shared/commands/registry.ts` | `COMMANDS`, `byPath()`, `byChannel()`, `UI_ONLY: Record<InvokeChannel, string>`, exhaustiveness check, `commandsHash` |
| `src/shared/commands/argv.ts` | pure argv → args parser driven by a spec's flags (used by the CLI and tests) |
| `src/main/commands/dispatch.ts` | the pipeline (§2) |
| `src/main/commands/callers.ts` | resolve a `Caller` from a token, a `LiveOwner`, the UI, the phone |
| `src/main/commands/context.ts` | `AsyncLocalStorage<CallContext>` (same pattern as `authorCompany` in `src/main/author/wire.ts`) |
| `src/main/commands/tokens.ts` | mint / verify / revoke session tokens (§3.2) |
| `src/main/commands/peer.ts` + `native/peercred/` | peer pid/uid of a socket connection and the process-tree check |
| `src/main/commands/socket.ts` | the local socket server (JSON lines) |
| `src/main/commands/scope.ts` | the scope matrix (§4) |
| `src/main/commands/approvals.ts` | ask-first approvals (§5) |
| `src/main/commands/requests.ts` | idempotency (§6) |
| `src/main/commands/audit.ts` | audit + undo (§7) |
| `src/main/commands/limits.ts`, `paging.ts` | paging, output bounds, depth/concurrency/spend (§8) |
| `src/main/commands/events.ts` | event scoping for `watch` / `wait` (§9) |
| `src/main/commands/agentContext.ts` | `agent-context` for one caller (§10) |
| `src/main/commands/mcp.ts`, `mcpAliases.ts` | generated MCP tools and the old tool names as aliases |
| `src/main/commands/composite/*.ts` | non-1:1 commands |
| `src/main/commands/wire.ts` | `registerCommandLayer(h)`: socket, token hooks, IPC re-point; called from `registerAllHandlers` |
| `src/cli/main.ts` | the `principia` CLI and `principia mcp`; bundled as `out/main/principia-cli.js` (new `electron.vite.config.ts` input `principia-cli`) |
| `build/bin/principia` | shell launcher shipped at `Principia.app/Contents/Resources/bin/principia` (new `extraResources` entry in `electron-builder.yml`: `from: build/bin, to: bin`) |
| `src/daemon/main.ts` | the session daemon, `out/main/principia-daemon.js` (runtime phase) |
| `src/main/db/schema.ts` (changed) | `DDL_COMMANDS`: `cmd_tokens`, `cmd_requests`, `cmd_approvals`, `cmd_audit`, `cmd_links`, `people`; `SCHEMA_VERSION` + 1 with a migration in `src/main/db/index.ts` |
| `resources/skills/principia/SKILL.md` | generated by `scripts/gen-principia-skill.mjs` from the registry |

### 1.2 The CommandSpec

```ts
// src/shared/commands/types.ts
export type Audience = 'agent' | 'human' | 'ui'   // agent: agents and humans; human: founder (CLI, phone) only; ui: Mac window only, never in the CLI
export type Risk = 'read' | 'write' | 'irreversible'
export type ApprovalKind = 'money' | 'customer_email' | 'public_post' | 'delete' | 'use_key' | 'publish_code' | 'routine'
export type Scope =
  | 'founder'   // founder only
  | 'general'   // founder + General: across every business (headlines and starting work only)
  | 'business'  // the caller's own business; founder and General may name one with --business
  | 'mine'      // only objects the caller is or started (its session, its task and children, its runs)
export interface CommandSpec<C extends InvokeChannel | null = InvokeChannel | null> {
  path: readonly string[]                 // ['task', 'create']
  aliases?: readonly (readonly string[])[]
  summary: string
  usage: string
  target: { channel: C } | { tool: string } | { composite: string }
  audience: Audience
  scope: Scope
  risk: Risk
  approval?: ApprovalKind                 // required when risk === 'irreversible'
  startsAgent?: boolean                   // counts against depth/concurrency/spend (§8.2)
  list?: { defaultLimit: number; maxLimit: number; native?: boolean }   // paged (§8.1)
  flags: readonly FlagSpec[]; positional?: readonly ArgSpec[]
  toRequest?(args: ParsedArgs, ctx: CallContext): unknown   // argv/MCP args → InvokeReq<C>; default: args as is
  resolveTarget?(req: unknown, h: ScopeHost): Target        // which business/session/task the call touches (§4)
  undo?(req: unknown, before: unknown, result: unknown): { path: string[]; args: unknown } | null
  examples?: readonly string[]; notes?: readonly string[]
}
```

---

## 2. The call pipeline (`src/main/commands/dispatch.ts`)

`dispatch(envelope, transportCaller): Promise<CallResult>`; the steps run in this order and stop at the first refusal.

1. **Envelope + version.** `{ v: 1, schema: '1.<minor>', command: string[] | channel, args, requestId?, cursor?,
   limit?, wait?, yes? }`. Major mismatch → `version_mismatch` (exit 4). Minor mismatch → runs, `meta.warning`.
2. **Caller.** From the transport: Electron IPC → `founder/ui`; Phone API → `founder/phone`; socket → token (§3).
3. **Command + audience.** Unknown → `unknown_command` with the closest paths. `ui` commands are refused off the
   Electron transport. `human` commands are refused for every caller that is not the founder. The phone is further
   limited to `PHONE_CHANNELS` (kept as is).
4. **Args.** `spec.toRequest` then `parseRequest(channel, req)` (existing zod). Errors → `bad_request` with field paths.
5. **Scope.** `spec.resolveTarget` → `{ companyId, sessionId?, taskId?, runId? }`; `scope.ts` decides (§4). Refusal →
   `forbidden` (exit 5) naming the scope, never the other business's data.
6. **Rate.** Per token: 30 calls/s burst, 600/min (`KeyedRateLimit` from `src/main/remote/auth.ts`). → `rate_limited`.
7. **Idempotency** (risk ≠ read): replay / in progress / conflict (§6).
8. **Limits** (`startsAgent`): depth, concurrency, spend (§8.2). Over spend becomes an approval, not a refusal.
9. **Approval** (risk = irreversible): founder/ui → runs (the UI keeps its own `ui:confirm`); founder/cli → needs
   `--yes` else `confirm_required`; everyone else → `waiting_for_you` (exit 3) and an approval card (§5).
10. **Execute** inside `context.run({ caller, requestId, depth, auditId })`, through `invokeLocal` / the tool / the
    composite. Handlers that spawn sessions or runs read the context to stamp `started_by` and `depth`.
11. **Bound** the output (§8.1).
12. **Record** the request outcome (§6) and the audit row with the undo (§7).
13. **Envelope.**

```jsonc
{ "ok": true, "result": {…}, "meta": { "command": "task create", "requestId": "r_…", "caller": "agent:co_x/s_y",
  "schema": "1.0", "nextCursor": "…", "truncated": false, "replayed": false, "warning": null } }
{ "ok": true, "status": "waiting_for_you", "approval": { "id": "ap_…", "kind": "delete", "summary": "…", "expiresAt": "…" }, "meta": {…} }
{ "ok": false, "error": { "code": "forbidden", "message": "…", "hint": "…" }, "meta": {…} }
```

CLI exit codes: 0 ok, 1 error, 2 usage, 3 waiting for you, 4 version mismatch, 5 forbidden, 6 Principia not reachable,
7 wait timed out, 8 approval denied or expired.

Error codes reuse `HiveError` (`src/shared/errors.ts`) plus `version_mismatch`, `confirm_required`, `rate_limited`,
`request_conflict`, `limit_reached`, `token_expired`, `peer_refused`.

---

## 3. Identity and tokens

### 3.1 Callers (`src/main/commands/callers.ts`)

```ts
export type Caller =
  | { kind: 'founder'; via: 'ui' | 'cli' | 'phone'; personId: 'founder' }
  | { kind: 'general'; sessionId: Id; personId: 'founder' }                       // a chat in co_personal (PERSONAL_COMPANY_ID, named General)
  | { kind: 'agent'; companyId: Id; sessionId: Id | null; agentId: Id | null; runId: Id | null; stepId: Id | null }
  | { kind: 'task'; companyId: Id; taskId: Id; runId: Id; stepId: Id }            // a run that holds a board task
  | { kind: 'slack'; companyId: Id; runId: Id | null; sessionId: Id | null; triggerId: Id | null }
```

Resolution reuses what exists, never the request's content (the author broker's rule, `src/main/author/broker.ts`):
`LiveOwner` (`{sessionId}` or `{stepId, runId}`) → session → `companyId` (`co_personal` → `general`); a step whose run
holds a board task → `task` (the same test `TASK_AUTHOR_TOOLS` uses); a run started by a Slack trigger or a session from
`slack:askAgent` → `slack`. Cloud chats keep their Mac session's caller: `hostedMcp.ts` forwards calls from the Mac
session it belongs to. `personId` is on every caller, audit row and approval so a business can later have more than one
person (§12.3).

### 3.2 Tokens (`src/main/commands/tokens.ts`, table `cmd_tokens`)

- **Minted at spawn**, one per owner: `SessionManager` in `src/main/sessions.ts` (next to `HIVE_SPAWN_ID`), chat
  sessions (`src/main/chat/chatSession.ts`, `codexSession.ts`), engine steps (where the Forum mints its step token,
  `src/main/forum/service.ts`), Slack runs. Value `pct_` + 32 random bytes base32; only its SHA-256 is stored.
- **Bound**: owner (`s_…` / `st_…`), the `Caller`, `depth`, `parentTokenId`, `issuedAt`, `expiresAt`, `lastUsedAt`.
- **Short-lived**: dies when its owner ends (session exit/kill/remove, step end, run cancel: the same hooks the reaper
  uses), or after 12 h without use, or 7 days at most; a step token also dies at the step's timeout.
- **Never widens**: a token can mint a child token only for a session/run its caller starts (`chat start`, `task start`,
  `agent ask`), with the same or a narrower caller and `depth + 1`. Scope and caller are frozen at mint; no command
  changes them.
- **Env** given to the owner (via `buildChildEnv`'s `hive` map, `src/main/childEnv.ts`): `PRINCIPIA_TOKEN`,
  `PRINCIPIA_SOCKET`, `PRINCIPIA_SCHEMA=1.<minor>`, and `PATH` with `<userData>/run/bin` first (holds the `principia`
  launcher written at startup with this build's exec path, the Forum-shim pattern). Never in argv.
- **Founder CLI token** (§12.4) is separate, lives in `<userData>/cli/founder.token` (0600), and the CLI ignores it
  whenever `HIVE_SPAWN_ID` is set (inside any Principia session).

### 3.3 The socket and the peer check (`socket.ts`, `peer.ts`)

- Unix domain socket `<userData>/run/principia.sock`, dir 0700, socket 0600. When the path is over 100 bytes (macOS
  `sun_path` is 104) it is `$TMPDIR/principia-<sha256(userData)[0..8]>.sock` in a 0700 dir. No TCP port.
- Protocol: JSON lines; one request per line, one response line (`watch`/`wait` stream several). Max request 256 KiB.
- **Peer check** on accept: `native/peercred` (a ~40-line N-API addon, `getsockopt(LOCAL_PEERPID)` and
  `getpeereid`, rebuilt with better-sqlite3 and node-pty in `postinstall`, asar-unpacked) gives the peer's pid and uid.
  - uid must equal ours, always.
  - session/step tokens: the peer pid must belong to the token owner's tree: its process group, or an ancestor chain
    (ppid, from the reaper's `ps` parsing in `src/main/engine/reaper.ts`, cached 2 s) reaching the owner's leader, or
    the reaper sampler's known descendants of that owner. Else `peer_refused`.
  - the founder CLI token: the peer must **not** descend from any live Principia owner (an agent can never borrow the
    founder's terminal token).
  - addon missing (dev without rebuild): tokens still work, `principia status` shows `peerCheck: unavailable` and the
    log warns once. The packaged build must have it (acceptance §13.1).

**The founder-token decision (approved by the founder).** A process an agent starts through `screen -dm`, `tmux new
-d`, `script`, or `osascript` → Terminal.app gets a fresh terminal outside every owner's tree and looks exactly like
the founder typing (QA pass 3 reproduced it with `screen -dmS x sh -c "… principia terminal send …"`). So the peer
check cannot be the only guard for the founder's paired terminal token (founder/cli), whose file any process of the
founder's user can read. It stays (it still stops direct reuse from inside a session's tree), and on top of it:

- **Every write from a paired terminal waits for a one-tap card** on the Mac and the iPhone (the ask-first card
  machinery, kind `terminal`; an irreversible command keeps its own kind and still needs `--yes`). The card's title
  is the exact `principia …` line and its body is the whole request (every argument, up to 64 KB; a longer request
  gets no card and is refused, nothing runs). Key values are never on a card (`keys set` shows its fields only). The
  terminal waits up to 2 minutes for the tap (`--wait 0` returns at once with the approval id, exit 3). Reads stay
  instant. Only `logout` and `app cli-devices untrust` skip the card: each only takes power away from that same
  terminal. The window (founder/ui) and the phone (founder/phone) are unaffected. `approval approve` from a terminal
  stays refused (approve on the Mac or the phone).
- **Keys are names only for every caller**, the founder's terminal included: no command returns a value (a value
  field in a keys answer is dropped by dispatch), `secrets:reveal` / `secrets:copy` are window-only. Browser cookie
  values are shown in the window only.
- **The founder token file is not readable through any command**: no command reads a file by path except `browser
  upload` (business roots only, no hidden files, no key-like names: `*.token` included) and `sim install` (a `.app`
  given to simctl, never read back).
- **Trust this terminal for N minutes** (default off): `principia app cli-devices trust <minutes>` (1-60) is itself a
  card the founder taps; it runs only as that approved card (the window and in-process callers cannot set it). While
  it lasts, that one terminal's plain business writes run without a card: an allow-list (`trustSkipsCard` in
  `src/shared/commands/presence.ts`), only writes an agent may run itself (audience agent, scope not founder, no
  approval or agent approval). Every founder-power command still asks while trusted: pairing a phone or a terminal
  (`cloud phone set|pair-link`, `cloud phone-link`, `cloud pair`, `app cli-devices approve`), cloud logins, keys,
  connections, `spend limits set`, `app settings set`, `app providers *`, `slack connect`, `approval deny|approve`,
  because a borrowed token could turn them into lasting power (a paired phone is a 90-day founder token). Outward
  writes (`slack post`, `slack draft-reply`, `open-url`, `sim open-url`, `browser cookies set`, `browser eval`),
  irreversible commands, the trust command itself and key values are never covered either. It ends at its time, at `app cli-devices untrust`, at `logout` or a revoke
  of that terminal, and when Principia restarts (kept in memory only).

So from a `screen`/`tmux`/osascript process an agent can at most read with the founder's token; every write waits for
the founder (tests: `qa-e2e-3.test.ts`, `fixer-e2e-3.test.ts`).

Why a leaked token is close to useless: it works only on this Mac, only through the local socket, only from inside the
owner's own process tree, only while the owner lives (12 h idle cap), only within its business, can never reach secret
values (no command returns them, §11 keys), and every irreversible command still waits for the founder's click.

---

## 4. Scopes (`src/main/commands/scope.ts`)

Who can reach what, by the spec's `scope` and the caller:

| Caller | `founder` | `general` | `business` | `mine` | audience allowed |
| --- | --- | --- | --- | --- | --- |
| founder (ui) | yes | yes, any business | any business | anything | agent, human, ui |
| founder (cli) | yes | yes | any (`--business`) | anything | agent, human |
| founder (phone) | only `PHONE_CHANNELS` | same | same | same | agent, human |
| general | no | yes: every business, the `general` commands only | read commands of any business (headlines) | its own chats and what it started | agent |
| agent | no | no | its own business | its session and what it started | agent |
| task | no | no | its business, read; writes only on its task and children (today's `TASK_MUTATIONS` rule) | its run, its task tree | agent |
| slack | no | no | its business: reads, `slack draft`, `task create`, `forum read`; nothing else | its run | agent, minus `startsAgent` beyond depth 1, minus browser |

`general` commands: `business list|show|create`, `chat start|send|result|list` (its own), `agent ask`, `task list|show|create`,
`ask list`, `approval list`, `activity list`, `spend summary`, `search chats|tasks`, `cloud run`. General never reaches a
business's keys, memory or connections (the rule already in `src/shared/hq.ts`).

`resolveTarget` resolves every id in the request to its business (as the Phone API does: an id from another business
answers `not_found`, so existence does not leak). A business-scoped command with no `--business` uses the caller's own;
`co_personal` is a business too (General's own space).

---

## 5. Ask-first approvals (`src/main/commands/approvals.ts`, table `cmd_approvals`)

- Irreversible kinds: `money` (spend, new machines, budgets), `customer_email`, `public_post` (Slack send/post, public
  shares), `delete`, `use_key` (moving or sharing a key, sending keys to the cloud), `publish_code` (merge into the
  default branch), `routine` (an agent creating/updating a workflow or schedule: today's author drafts, unchanged).
  Reading, starting chats and filing tasks never need one.
- Flow: dispatch writes `cmd_approvals(id, request_id, person_id, caller json, command, args_redacted json, kind,
  summary, status 'pending', ask_id, created_at, expires_at, decided_at, decided_by, decided_via)` and an `Ask`:
  `ASK_KINDS` gains `'command'`, `ASK_CHANNELS` gains `'cli'` (`src/shared/live.ts`), options
  `[{id:'approve',kind:'allow'},{id:'deny',kind:'deny'}]`, `title` = one plain line ("Marketing agent wants to delete
  routine Weekly digest"), `detail` = redacted args. `ask:updated` puts it in Needs you on the Mac (and a macOS
  notification through `src/main/notify.ts`) and on the phone's Needs you (live socket today; Web Push in runtime §13.3).
- `asks:answer` on a `command` ask calls `approvals.decide`. Approve → dispatch re-runs the stored call **once**, under
  the original caller and request id, and records the outcome on the request; deny → `denied`.
- Timeout: default 30 min, the caller may ask `--approval-timeout 1m..24h`. When nobody answers: status `expired`, the
  Ask closes `answeredVia: 'timeout'`, nothing runs, and the waiting caller (or the next `request show`) gets
  `{ status: 'expired', message: 'Nobody answered in 30 min; nothing was done.' }` (exit 8).
- The caller can block: `--wait <s>` (≤ 3300, the author broker's `MAX_WAIT_S`), or later `principia wait --for
  approval <id>` / `principia request show <id>`.

---

## 6. Idempotent mutations (`src/main/commands/requests.ts`, table `cmd_requests`)

- Every write takes `--request-id <id>` (`[A-Za-z0-9_-]{8,64}`); the CLI generates one when absent and prints it on a
  transport failure. `--retry-request <id>` = the same id, said on purpose (Orca's flag).
- Key `(principal, request_id)`; principal = founder, or the token's owner. Row: `command`, `args_hash` (sha256 of the
  canonical JSON), `status` (`running` | `done` | `failed` | `waiting` | `denied` | `expired`), `outcome` (the envelope,
  ≤ 64 KiB, bigger results kept as a pointer + summary), `approval_id`, `created_at`, `finished_at`. Kept 7 days.
- Same id + same args: `done/failed` → the recorded envelope with `meta.replayed: true`; `running` → `{ status:
  'in_progress' }`; `waiting` → the same `waiting_for_you`. Same id + other args → `request_conflict`.
- `principia request show <id>` reads it (Orca's `request-show`). Survives app restarts (it is in hive.db).
- The UI's writes get a generated id too, so a double click replays instead of repeating.

---

## 7. Audit and undo (`src/main/commands/audit.ts`, table `cmd_audit`)

- Row per call: `id, at, person_id, caller_kind, caller_id, company_id, command, channel, args_redacted (≤ 4 KiB,
  redacted with the existing secret redaction), request_id, outcome (ok | error | waiting | denied | expired |
  replayed), error_code, duration_ms, approval_id, undo json`.
- Recorded: every call from every non-UI caller (reads too), and every UI write. UI reads are not recorded (the
  renderer refetches on every `data:changed`; recording them would bury the log).
- Undo: `spec.undo(req, before, result)` returns the inverse command when one exists (archive ↔ unarchive, pause ↔
  resume, schedule enable ↔ disable, playbook on ↔ off, task update → its previous fields, memory mutate →
  `memory:revertRun`). `principia activity undo <auditId>` runs it as a normal call (audited, scoped, the founder only).
- Kept 90 days. `activity list` reads it; the Mac's Activity view (UI phase) shows it.

---

## 8. Limits (`src/main/commands/limits.ts`, `paging.ts`)

### 8.1 Paging and bounded output

- Every list takes `--limit` (default 50, max 500 unless the spec says less) and `--cursor`. Handlers that page natively
  (`forum:messages`, `agents:list`, `history:list`) get the limit passed through; the rest are sliced by `paging.ts`
  (cursor = base64 `{offset, queryHash}`; a changed query invalidates it).
- Every response is capped: 256 KiB for agents/general/task/slack, 4 MiB for the founder. A cut response says
  `meta.truncated: true` and the hint (narrower flags or the next cursor). Single string fields over 64 KiB are cut with
  `…[truncated N bytes]`.
- Logs and terminals: `run log`, `terminal read` return at most 2,000 lines per call with a cursor.

### 8.2 Agents starting agents

`startsAgent` commands (`chat start`, `agent ask`, `task start`, `workflow run`, `schedule run`, `forum
start-conversation`, `cloud run`) are counted **per business**:

- **depth**: founder/UI/General-started work is depth 0 (its token depth 1); a token of depth 3 cannot start more →
  `limit_reached`.
- **concurrency**: at most 4 live sessions/runs started by agents in one business (sessions + runs with `started_by`
  not the founder; new columns `started_by TEXT`, `depth INTEGER` on `sessions` and `runs`).
- **spend**: agent-started work in one business may use $20 per UTC day (summed from `usage:summary` costs of
  agent-started sessions/runs); past it the call becomes a `money` approval ("Agents in Acme spent $20 today; allow $20
  more?").
- Defaults in settings `commandLimits: { depth, concurrency, spendUsdPerDay }`, per-business overrides in
  `commandLimits.perCompany[companyId]`; changed with `principia spend limits set` (founder).

---

## 9. Events: `watch` and `wait` (`src/main/commands/events.ts`)

- The stream is `onEmit` in `src/main/ipc.ts` (the same events the UI gets, `EventMap`). `eventScope(event, payload)`
  maps each to a business (the Phone API's resolution: `askCompany`, session/run/task company) or `global`.
- `principia watch [--business X] [--events a,b] [--json]` streams `{ at, event, companyId, payload }` lines the caller
  may see (§4). A business agent also gets `command:done` lines: every finished write recorded for its business
  (whichever door: a task created from the window, the CLI or another agent), with the command and the caller's kind,
  never the args; tasks' `data:changed` names its business too. Excluded: `pty:data`, `chat:ops` (use `terminal read` / `chat show`), `window:state`, `ui:command`,
  `chime:play`, `activity:changed` (UI only). Payloads capped at 16 KiB each.
- `principia wait --for done|needs-you|idle|approval (--chat <id> | --task <id> | --run <id> | --agent <id> |
  --approval <id>) [--timeout <s>]`, held server-side (≤ 3300 s), exit 7 on timeout with the current state:
  - `done`: session ended, run reached a final status, task in review/done/canceled, approval decided;
  - `needs-you`: an open Ask or approval on the target, or its agent `needs_you`;
  - `idle`: its root agent `idle` (turn finished, waiting for input).
- `chat result --wait <s>` (the old `hq_chat_result`) is `wait --for idle|done` + `chat show`.

---

## 10. Agent context, MCP, version, skill

- `principia agent-context --json` (Orca's shape, plus caller and limits):
  `{ schemaVersion: '1.0', app: { version }, commandsHash, caller: { kind, id, business: {id, name}, depth, expiresAt },
  limits, commands: [{ command, path, aliases, summary, usage, flags, positionalArgs, risk, approval, scope, examples,
  notes }], events: [...], skill: { name: 'principia', version } }`. `commands` lists **exactly** what this caller may
  run (audience and scope applied), so an agent never sees a command it would be refused.
- **Generated MCP** (`src/main/commands/mcp.ts`): `principia mcp` (stdio, in the CLI bundle, using the token in its env)
  exposes one tool per agent command: name `principia_<noun>_<verb>`, `inputSchema` = `z.toJSONSchema` of the command's
  args (zod 4), `readOnlyHint` for reads. `mcpAliases.ts` keeps today's names working with argument adapters:
  `hq_overview → business list --overview`, `hq_start_chat → chat start`, `hq_chat_result → chat result`,
  `hq_create_company → business create`, `task_* → task …`, `forum_* / team_* → forum …`, `hive_workflow_* → workflow
  …`, `slack_* → slack …`, `company_* → business department …/task create`, `connections_list → connection list`,
  `principia_repos → project list`, `principia_start_session → chat start`, `browser_* → browser …`. The `hive`,
  `principia-forum` and `principia-browser` servers become this one server; `hivemem` (memory_*) stays its own server in
  the CLI phase and is mapped to `memory …` commands later. Cloud chats get the same tools through `hostedMcp.ts`
  unchanged (it forwards to the stdio server a local chat runs).
- **Version**: `COMMAND_SCHEMA` major changes when a command is removed/renamed or a required arg changes; minor on
  additions. The CLI sends its schema; mismatch handling in §2, step 1. `CloudRuntime` (`src/cloud/contract.ts`) gains
  `schemaVersion`; the Mac compares it on link and in hosted calls (major: refuse hosted commands and say so in Cloud;
  minor: warn). `commandsHash` = sha256 of the sorted command paths + flag names.
- **Skill**: `resources/skills/principia/SKILL.md` (frontmatter `version: 1.<minor>`) is generated from the registry by
  `scripts/gen-principia-skill.mjs`; a test fails when it is stale. `principia skills get principia` prints it. Chat and
  step prompts get one line: "Run `principia agent-context --json` to see what you can do here."

---

## 11. The command tree

Legend. **Aud**: A = agent (agents and humans), H = human (founder CLI/phone only), U = Mac UI only (not in the CLI;
reason given). **Scope**: F founder, G general, B business, M mine. **Risk**: R read, W write, X irreversible (approval
kind). NEW = a channel or tool to add. Every command takes `--json`, writes take `--request-id/--retry-request`, lists
take `--limit/--cursor`, business commands take `--business <name|id>` (founder/General).

### business (company:*, departments:*, board:*, playbooks:*, dashboards:*, onboarding:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `business list [--overview] [--archived]` | `company:list` (+ `company:overview`, hq overview composite with `--overview`) | A | G (agents: their row only) | R |
| `business show <b>` | composite: `company:overview` + `app:dashboard` + vibiz links (§12.1) | A | B | R |
| `business create --name --brief [--website]` | composite: hq `createCompany` (rate 3/h, `HQ_CREATE_PER_HOUR`) | A (General) | G | W |
| `business update <b> [--name …]` | `company:update` | H | F | W, undo |
| `business archive <b>` / `unarchive` | `company:archive` | H | F | W, undo |
| `business pause <b>` / `resume` | `company:pause` | H | F | W, undo |
| `business assign-project <project> <b>` | `company:assignRepo` | H | F | W |
| `business export <b>` / `import <file>` / `import --preview` | `company:export` / `company:import` / `company:previewImport` | H | F | R / W / R |
| `business passport export|preview|import|sync|connect|pull` | `company:exportOpenPassport`, `previewOpenPassport`, `importOpenPassport`, `openPassportSync`, `passportConnect`, `passportImport` | H | F | R/W |
| `business department list` | `departments:list` | A | B | R |
| `business department save|archive|presets` | `departments:save`, `departments:archive`, `departments:createPresets` | H | F | W |
| `business autopilot show` / `set on|off` | `board:autopilotPreview` / `board:autopilot` | A / H | B / F | R / W, undo |
| `business playbook list|summary|overview` | `playbooks:list`, `playbooks:summary`, `playbooks:overview` | A | B | R |
| `business playbook on|configure|pause|off` | `playbooks:turnOn`, `configure`, `setPaused`, `turnOff` | H | F | W, undo |
| `business dashboard list|keys` | `dashboards:list`, `dashboards:keys` | A | B | R |
| `business dashboard refresh` | `dashboards:refresh` | A | B | W |
| `business dashboard install|update|remove` | `dashboards:install`, `update`, `remove` | H | F | W / W / X delete |
| `business link vibiz <slug>` / `unlink` | NEW `company:link` / `company:unlink` (§12.1) | H | F | W |
| `business login claude|codex <b>` | NEW composite (§12.2) | H | F | W |
| `business onboarding status` | `onboarding:status` | H | F | R |

U: `company:save` (legacy, superseded by update), `company:reorder` (drag order), `company:logos`,
`company:logoCandidates`, `company:setLogo` (images), `departments:reorder`, `dashboards:sample` (preview data), all of
`onboarding:*` except status (pickers and the guided flow; the CLI path is `business create`).

### agent (companyAgents:*, agents:*, chat:openAgent, chat:sendAgent)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `agent list` | `companyAgents:list` | A | B | R |
| `agent show <agent>` | composite: `companyAgents:list` + `agents:get` of its live root | A | B | R |
| `agent save` / `archive` | `companyAgents:save` / `companyAgents:archive` | H | F | W / W, undo |
| `agent pause` / `resume` | `companyAgents:pause` / `companyAgents:resume` | H | F | W, undo |
| `agent ask <agent> <text>` | `chat:sendAgent` | A | B (General: any) | W, startsAgent |
| `agent open <agent>` | `chat:openAgent` | A | B | W |
| `agent live list [--status]` | `agents:list` | A | B | R |
| `agent live show <id>` | `agents:get` | A | B | R |
| `agent events <id>` | `agents:events` | A | B | R, paged |
| `agent reply <id> <text>` | `agents:reply` | A | M (agents it started; founder any) | W |

### chat (sessions:* for chats, chat:*, history:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `chat list` | `sessions:list` (kind chat) | A | B (agents: M) | R |
| `chat start <prompt> [--project] [--agent] [--cloud]` | `sessions:create` / hq `startChat` composite | A | B (General: any) | W, startsAgent |
| `chat show <id>` | `chat:snapshot` | A | M (founder/General: B) | R, bounded |
| `chat result <id> [--wait s]` | composite (§9) | A | M | R |
| `chat send <id> <text>` | `chat:send` | A | M | W |
| `chat interrupt <id> [--send-now]` | `chat:interrupt` | A | M | W |
| `chat model <id> <model>` | `chat:setModel` | A | M | W |
| `chat files <id> <query>` | `chat:files` | A | M | R |
| `chat rename|stop|restart|retry <id>` | `sessions:rename`, `sessions:kill`, `sessions:restart`, `sessions:retry` | A | M | W |
| `chat handoff <id> --to claude|codex` | `sessions:handoff` | A | M | W |
| `chat answer <id> <requestId> allow|deny` | `chat:answer` | H | F | W (an agent never answers another agent's permission prompt) |
| `chat mode <id> <mode>` | `chat:setPermissionMode` | H | F | W (never an agent: it widens permissions) |
| `chat queue-edit` | `chat:queueEdit` | H | F | W |
| `chat to-terminal|to-chat <id>` | `chat:toTerminal`, `chat:toChat` | H | F | W |
| `chat remove <id>` | `sessions:remove` | H | F | X delete |
| `chat history list|show|resume` | `history:list`, `history:get`, `history:resume` | A | B | R / R / W |

U: `sessions:attach` (renderer pty attach), `sessions:saveImage` (pasted image), send channels `sessions:write`,
`sessions:resize`.

### task (tasks:*, taskWork:*, plans:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `task list [--status] [--agent]` | `tasks:list` | A | B | R, paged |
| `task show <id>` | `tasks:get` | A | B | R |
| `task create <title> [--brief] [--parent] [--agent]` | `tasks:create` | A | B (task callers: children of their task) | W |
| `task update <id> …` | `tasks:update` | A | B (task callers: own tree) | W, undo |
| `task comment <id> <text>` | `tasks:comment` | A | B | W |
| `task brief <id> <op>` | `tasks:brief` | A | B (task callers: own) | W |
| `task assign <id> <agent>` | `tasks:assign` | A | B (task callers: own children) | W, undo |
| `task start <id>` | `tasks:start` | A | B | W, startsAgent |
| `task stop|pause <id>` | `tasks:stop`, `tasks:pause` | A | M (founder: any) | W |
| `task approve|send-back|answer|unpark|accept-route|takeover <id>` | `tasks:approve`, `sendBack`, `answer`, `unpark`, `acceptRoute`, `takeover` | H | F | W |
| `task preview-github <url>` | `tasks:previewGithub` | A | B | R |
| `task work start|refresh|resolve-gone <id>` | `taskWork:start`, `refresh`, `resolveGone` | A | B | W |
| `task work merge <id>` | `taskWork:merge` | A | B | X publish_code |
| `task work remove <id>` | `taskWork:remove` | A | B | X delete |
| `task plan list|show` | `plans:list`, `plans:get` | A | B | R |
| `task plan create|redraft|save` | `plans:create`, `plans:redraft`, `plans:saveDraft` | A | B | W |
| `task plan approve|autonomy|start|pass|send-back|resume|pause|archive|publish` | `plans:approve`, `setAutonomy`, `start`, `pass`, `sendBack`, `resume`, `pause`, `archive`, `publish` | H | F | W |
| `task plan discard <id>` | `plans:discard` | H | F | X delete |

U: `tasks:openSession`, `taskWork:openEditor` (open windows), `tasks:proofPreview` (image data URL).

### project (repos:*, profiles:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `project list` | `repos:list` | A | B | R |
| `project siblings <id>` | `repos:siblings` | A | B | R |
| `project add <path>` | `repos:add` | H | F | W |
| `project update|move <id>` | `repos:update`, `repos:move` | H | F | W |
| `project remove <id>` | `repos:remove` | H | F | X delete |
| `project profile list` | `profiles:list` | A | B | R |
| `project profile create|update|remove` | `profiles:create`, `update`, `remove` | H | F | W / W / X delete |

U: `repos:pick` (folder picker).

### worktree (worktrees:*, NEW code-work channels)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `worktree list [--project]` | `worktrees:list` | A | B | R |
| `worktree branches <project>` | `worktrees:branches` | A | B | R |
| `worktree create <project> --name [--base]` | NEW `worktrees:create` (uses `src/main/worktrees.ts`) | A | B | W |
| `worktree diff <id> [--staged] [--stat]` | NEW `worktrees:diff` (bounded, paged by file) | A | B | R |
| `worktree pr create <id> --title [--body]` | NEW `worktrees:prCreate` (`gh pr create`, with the business's GitHub login) | A | B | W |
| `worktree pr show <id>` | NEW `worktrees:prShow` | A | B | R |
| `worktree remove <id>` | `worktrees:remove` | A | B | X delete |
| `worktree delete-branches <project> <branch…>` | `worktrees:deleteBranches` | H | F | X delete |

### terminal (sessions:* with a pty, processes:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `terminal list` | `sessions:list` (kind pty) | A | B (agents: M) | R |
| `terminal create [--project] [--command]` | `sessions:create` (pty) | A | B | W, startsAgent when it launches an agent CLI |
| `terminal read <id> [--cursor] [--limit] [--screen]` | NEW `sessions:read` (tail buffer / `remote/terminalFeed.ts` screen) | A | M (founder/General: B) | R |
| `terminal send <id> --text [--enter] [--interrupt]` | NEW `sessions:send` (main-side write, the Phone's guarded path: never into a dialog) | A | M | W |
| `terminal wait <id> --for exit|idle` | composite (§9) | A | M | R |
| `terminal close <id>` | `sessions:kill` | A | M | W |
| `terminal leftovers` / `stop <pid…>` | `processes:leftovers` / `processes:stop` | H | F | R / W |

### workflow (workflows:*, runs:*, schedules:*, author:*, marketplace:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `workflow list|show|validate` | `workflows:list`, `workflows:get`, `workflows:validate` | A | B | R |
| `workflow schema` | composite (`hive_workflow_schema`) | A | B | R |
| `workflow create|update` | `workflows:create`, `workflows:update` (agents: an author draft, today's broker) | A | B | X routine for agents; W for founder |
| `workflow duplicate|export|import` | `workflows:duplicate`, `export`, `import` | H | F | W |
| `workflow remove <id>` | `workflows:remove` | H | F | X delete |
| `workflow run <id> [--input k=v]` | `runs:start` (agents: author run grants) | A | B | W, startsAgent |
| `workflow runs` / `run show|log` | `runs:list` / `runs:get`, `runs:stepLog` | A | B | R, paged |
| `workflow run cancel|rerun <id>` | `runs:cancel`, `runs:rerun` | A | M / B | W |
| `workflow run retry-at <id> <when>` | `runs:retryAt` | H | F | W |
| `workflow schedule list|preview|events` | `schedules:list`, `preview`, `events` | A | B | R |
| `workflow schedule create|update` | `schedules:create`, `schedules:update` | A | B | X routine for agents |
| `workflow schedule run <id>` | `schedules:runNow` | A | B | W, startsAgent |
| `workflow schedule enable|disable|skip-next|pause-all` | `schedules:setEnabled`, `skipNext`, `pauseAll` | H | F | W, undo |
| `workflow schedule remove <id>` | `schedules:remove` | H | F | X delete |
| `workflow draft list|show|grants` | `author:list`, `author:get`, `author:grants` | A | B | R |
| `workflow draft decide <id>` / `revoke-run` | `author:decide` / `author:revokeRun` | H | F | W |
| `workflow market list|preview` / `install` | `marketplace:list`, `preview` / `install` | A / H | B / F | R / W |

U: `runs:openAsSession`.

### memory (memory:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `memory overview|graph|entity|facts|links|proposals|vault` | `memory:overview`, `graph`, `entity`, `facts`, `links`, `proposals`, `vault` | A | B | R, paged |
| `memory note <text>` | `memory:note` | A | B | W |
| `memory mutate …` | `memory:mutate` | A | B | W, undo (`memory:revertRun`) |
| `memory revert-run <runId>` | `memory:revertRun` | H | F | W |
| `memory delete <id>` | `memory:delete` | H | F | X delete |
| `memory grants|pause|export` | `memory:grants`, `memory:setPaused`, `memory:export` | H | F | R / W / R |

(`memory search` is under search.) General has no memory commands (§4).

### keys (secrets:*: names only) and connection (connections:*, gateway:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `keys list` | `secrets:list` (names, scope, updatedAt; never values) | A | B | R |
| `keys set <name>` (value from stdin only) | `secrets:set` | H | F | W |
| `keys import-env <file>` | `secrets:importEnv` | H | F | W |
| `keys move <name> --to <b>` | `secrets:move` | H | F | X use_key |
| `keys remove <name>` | `secrets:remove` | H | F | X delete |
| `connection list|show|usage|sources|key-tools` | `connections:list`, `get`, `usage`, `sources`, `keyTools` | A | B | R |
| `connection connect-key|sign-in|settings|choose|confirm` | `connections:connectKey`, `signIn`, `settings`, `choose`, `confirm` | H | F | W |
| `connection reuse <service> --from <b>` | `connections:reuse` | H | F | X use_key |
| `connection disconnect <service>` | `connections:disconnect` | H | F | X delete |
| `connection gateway list` | `gateway:list` | A | B | R |
| `connection gateway save|remove|test|connect|disconnect` | `gateway:save`, `remove`, `test`, `connect`, `disconnect` | H | F | W |

U (never in the CLI: values stay in the window): `secrets:reveal`, `secrets:copy`, `secrets:parseEnv`,
`secrets:pickEnvFile`.

### browser (browser:*, the browser tool ops, NEW extras)

| Command | Target | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `browser state|scopes` | `browser:state`, `browser:scopes` | A | B | R |
| `browser goto <url>` / `back|forward|reload` | `browser:navigate` / `browser:nav` (tools `browser_navigate`, `browser_back`…) | A | M (its own browser scope) | W |
| `browser tab list|new|close|select` | `browser:tab` / tool `browser_tabs` | A | M | W |
| `browser snapshot|click|hover|type|press|select|scroll|screenshot|console|network|wait` | tools `browser_snapshot`, `browser_click`, … (`src/main/browser/tools.ts`) | A | M | R / W |
| `browser takeover on|off` | `browser:takeover` | H | F | W |
| `browser clear` | `browser:clear` | H | F | X delete |
| `browser eval|upload|download|cookies list|set|clear|pdf|device` | NEW (extras §12.5) | A | M | W (cookies clear: X delete) |

U: `browser:bounds`, `browser:openShot`.

### search

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `search chats <q>` | `history:search` | A | B (General: G) | R |
| `search tasks <q>` | composite over `tasks:list` | A | B (General: G) | R |
| `search forum <q>` | `forum:search` | A | B | R |
| `search slack <q>` | `slack:search` | A | B | R |
| `search memory <q>` | `memory:search` | A | B | R |
| `search <q>` | composite: all of the above the caller may run, merged, paged | A | B | R |

### spend (usage:*, limits)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `spend summary [--range]` | `usage:summary` (filtered to the business) | A | B (General: G) | R |
| `spend tokens [--range]` | `usage:tokens` | A | B | R |
| `spend limits show` | NEW composite (§8.2) | A | B | R |
| `spend limits set [--depth] [--concurrency] [--spend-usd-per-day] [--reset] [--business]` | composite: the `commandLimits` settings row (defaults, or one business's own) | H | F | W, undo |
| `spend disk` / `cleanup list` | `usage:disk` / `usage:cleanupList` | H | F | R |
| `spend cleanup run` | `usage:cleanup` | H | F | X delete |

U: `activity:open`, `activity:close` (the token-activity layer subscription).

### cloud (cloud:*, remote:*)

All H/F unless said. Reads (R): `cloud state|summary|providers|accounts|devices|asks|proposals|runs|run|run log|machine
show|machine info|machine options|move plan` → `cloud:state`, `summary`, `providers`, `accounts`, `devices`, `asks`,
`proposals`, `runs`, `run`, `runLog`, `machine`, `machineInfo`, `machineOptions`, `movePlan`.

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `cloud run <b> [--workflow]` | `cloud:runOnce` | A | B (General: G) | W, startsAgent |
| `cloud run cancel <id>` | `cloud:runCancel` | A | M | W |
| `cloud pair|unlink` | `cloud:pair`, `cloud:unlink` | H | F | W / X delete |
| `cloud provider put|test` (secret from stdin) / `delete` | `cloud:providerPut`, `providerTest` / `providerDelete` | H | F | W / X delete |
| `cloud login claude|codex|cancel` | `cloud:loginClaude`, `loginCodex`, `loginCancel` | H | F | W |
| `cloud move` / `bring-back` | `cloud:move` / `cloud:bringBack` | H | F | W |
| `cloud answer` / `proposal decide` | `cloud:answer` / `cloud:decideProposal` | H | F | W |
| `cloud device revoke <id>` | `cloud:revokeDevice` | H | F | X delete |
| `cloud login-link|phone-link` | `cloud:loginLink`, `cloud:phoneLink` | H | F | W |
| `cloud pause [--business]` | `cloud:pause`, `cloud:pauseCompany` | H | F | W, undo |
| `cloud connection authorize` | `cloud:connectionAuthorize` | H | F | W |
| `cloud github connect|remove` / `vibiz connect|remove` | `cloud:githubConnect`, `githubRemove`, `vibizConnect`, `vibizRemove` | H | F | W / X delete |
| `cloud keys on|off <name>` / `sync` | `cloud:keyCloud` / `cloud:keysSync` | H | F | X use_key |
| `cloud machine create` | `cloud:machineCreate` | H | F | X money |
| `cloud machine retry|wake` | `cloud:machineRetry`, `cloud:machineWake` | H | F | W |
| `cloud machine delete` | `cloud:machineDelete` | H | F | X delete |
| `cloud phone state|on|off|tunnel|pair-link` | `remote:state`, `remote:setEnabled`, `remote:tunnel`, `remote:pairLink` | H | F | R/W |
| `cloud phone revoke <id>` / `sign-out-all` | `remote:revoke` / `remote:signOutAll` | H | F | X delete |

### artifact (artifacts:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `artifact list [--kind]` | `artifacts:list` | A | B | R, paged |
| `artifact peek <id>` | `artifacts:peek` | A | B | R, bounded |
| `artifact trash <id>` | `artifacts:trash` | A | B | X delete (Finder Trash) |
| `artifact share <id> [--expires]` | NEW (extras §12.5) | A | B | X public_post |

U: `artifacts:thumbnail`, `quickLook`, `open`, `reveal`, `copyPath`, `openDir`, send `artifacts:startDrag`.

### ask (asks:*, approvals, chatCompany:*, orchestrator:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `ask list [--open]` | `asks:list` | A | M (General: G; founder: all) | R |
| `ask answer <id> [--option] [--text]` | `asks:answer` | H | F | W (an agent never answers an ask) |
| `approval list` / `show <id>` | NEW composite on `cmd_approvals` | A | M (founder: all) | R |
| `approval approve|deny <id>` | NEW → `approvals.decide` | H | F | W |
| `proposal list` / `decide <id>` | `chatCompany:list` / `chatCompany:decide` | A / H | B / F | R / W |
| `suggestion list|decisions|for-run` | `orchestrator:suggestions`, `decisions`, `forRun` | A | B | R |
| `suggestion decide <id>` | `orchestrator:decideSuggestion` | H | F | W |

U: `chatCompany:open`.

### activity (NEW, cmd_audit)

| Command | Target | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `activity list [--business] [--caller] [--command] [--since]` | composite on `cmd_audit` | A | M (agents: own calls; General: G headlines; founder: all) | R, paged |
| `activity show <id>` | composite | A | M | R |
| `activity undo <id>` | composite (§7) | H | F | W |

U: `app:markSeen`.

### forum (forum:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `forum state|read|thread|invites` | `forum:state`, `forum:messages`, `forum:thread`, `forum:invites` | A | B | R, paged |
| `forum post|reply|edit|react|mark-read` | `forum:post`, `forum:edit` (own messages), `forum:react`, `forum:markRead` | A | B | W |
| `forum channel new|update|membership` / `dm` | `forum:createChannel`, `updateChannel`, `membership` / `forum:openDm` | A | B | W |
| `forum conversation start|run` / `collab` | `forum:startConversation`, `forum:runConversation` / `forum:collab` | A | B | W, startsAgent |
| `forum to-task <msg>` | `forum:toTask` | A | B | W |
| `forum decide|answer` | `forum:decide`, `forum:answer` | H | F | W |
| `forum invite|revoke-invite|accept-invite` | `forum:invite`, `revokeInvite`, `acceptInvite` | H | F | W / X delete / W |
| `forum ask|mention|ask-agent|activity|usage|board` | today's Forum tools (`forum_ask`, … `team_board`) via the Forum service | A | B | R/W |

The `forum` shim stays as an alias: `forum <args>` → `principia forum <args>`.

### slack (slack:*, slackTriggers:*)

| Command | Channel | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `slack status|channels|users|messages|thread|permalink|company` | `slack:status`, `channels`, `users`, `messages`, `thread`, `permalink`, `company` | A | B (the business Slack is linked to) | R |
| `slack draft <channel> <thread> <text>` | tool `slack_draft_reply` | A | B | W |
| `slack drafts` / `draft show` | `slack:drafts` / `slack:draftGet` | A | B | R |
| `slack draft send|discard <id>` | `slack:draftDecide` | A | B | X public_post (send) / W |
| `slack post <channel> <text>` | tool `slack_post` | A | B | X public_post |
| `slack connect|disconnect|test|retry|manifest|join|join-all|mark-read|backfill|test-alert|set-company` | `slack:connect`, … `setCompany` | H | F | W |
| `slack ask-agent <channel> <thread>` | `slack:askAgent` | H | F | W, startsAgent |
| `slack trigger list|events` | `slackTriggers:list`, `events` | A | B | R |
| `slack trigger create|update|enable|test` / `remove` | `slackTriggers:create`, `update`, `setEnabled`, `test` / `remove` | H | F | W / X delete |

### app and meta (app:*, settings:*, providers:*, updates:*, linear:*, ui:*, CLI-only)

| Command | Target | Aud | Scope | Risk |
| --- | --- | --- | --- | --- |
| `status` | `app:status` + socket/daemon/peer-check/version | A | — | R |
| `app info` | `app:info` | A | — | R |
| `app settings get|set` | `settings:get` / `settings:update` | H | F | R / W, undo |
| `app providers` | `providers:list` | A | — | R |
| `app providers claude-auth|sign-in|…` | `providers:claudeAuth`, `claudeSignIn`, `claudeSignInWait`, `claudeSignInCode`, `claudeSignInCancel` | H | F | W |
| `app update state|check|restart` | `updates:state`, `updates:check`, `updates:restart` | H | F | R / W / W |
| `app linear status` | `linear:status` | H | F | R |
| `open-url <url>` | NEW (extras §12.5; founder: `app:openExternal`) | A | B | W |
| `app cli-devices trust <minutes>` / `untrust` | composite (§3.3: the trust window, only through a tapped card) | H | F | W |
| `agent-context`, `watch`, `wait`, `request show`, `skills list|get`, `mcp`, `login`, `logout`, `version` | CLI/composite | A (login/logout: H) | — | R |
| `serve`, `serve service install|status|uninstall` (CLI-local, §13.3.1), `serve restore status|pause|resume`, `daemon status`, `backup list|create|verify|restore` | runtime §13.3 | H | F | R/W (restore: X delete) |

U: `app:home`, `app:canvas` (view composites, replaced by commands in the UI phase), `app:quit`, `app:showItemInFolder`,
`app:hideWindow`, `ui:contextMenu`, `ui:confirm`, `ui:setEdited`, `clipboard:writeText`, `linear:*` except status (out of
scope for agents), `providers:*` sign-in pickers when they need a window.

---

## 12. Business layer and extras (designs)

### 12.1 Link a business to its thelastapi (vibiz) projects

- Table `cmd_links(company_id, kind 'vibiz', ref (project slug), added_at, added_by)`; commands `business link vibiz
  <slug>` / `unlink` (founder).
- `business show` adds `vibiz: [{ slug, site, payments, inbox, error? }]`, gathered in
  `src/main/business/vibiz.ts` by running the **vibiz CLI's read-only JSON commands** (a fixed allowlist in that file;
  QA checks it has no write verb) with the business's own vibiz key from its keys, 10 s timeout, cached 60 s, failures
  shown as `error` and never blocking the rest. Principia orchestrates; it never re-implements a vibiz command. Agents
  that need vibiz work run `vibiz` themselves with their business's key (connections already provide it).

### 12.2 Claude/Codex logins per business

- `<userData>/companies/<slug>/accounts/claude` (`CLAUDE_CONFIG_DIR`) and `…/codex` (`CODEX_HOME`), created on `business
  login claude|codex` (founder; runs the provider's login in the founder's terminal, or a Mac sheet in the UI).
- Spawns (`sessions.ts`, chat sessions, engine steps) use the business's dir when it has a login, else the system
  login. `business show` says which login each provider uses (`business` or `system`), never a credential.

### 12.3 More than one person

- Table `people(id, name, role, company_ids json, created_at)` with one row `founder`. `person_id` is on tokens,
  approvals, requests and audit; scope checks take `(person, caller)`. No invite flow now; the founder is the only
  person who can exist.

### 12.4 The founder's own terminal (pairing)

- `principia login` outside any Principia session: the CLI connects with no token and asks to pair; the Mac shows a
  `command` approval with a 4-digit code the terminal also prints; Approve → a founder token (`via: 'cli'`, 30 days
  sliding, rotated on use like phone tokens in `src/main/remote/auth.ts`) saved at `<userData>/cli/founder.token` 0600.
  `principia logout` revokes it; `app cli-devices list|revoke` (H, F) lists and revokes paired terminals.
- The packaged CLI on PATH: Settings → "Install the principia command" symlinks `~/.local/bin/principia` →
  `Principia.app/Contents/Resources/bin/principia` (no sudo; tells the founder if `~/.local/bin` is not on PATH).

### 12.5 Extras

- **artifact share**: a private link through the founder's linked cloud (`src/cloud/control/shares.ts`, expiring, 7
  days default); not linked → `error: cloud_not_linked`. Agents: `public_post` approval.
- **open-url**: opens an http(s) URL on the founder's screen (`shell.openExternal`); agents rate-limited to 3/min per
  token, audited; other schemes refused.
- **browser**: `eval <js>`, `upload --element --files`, `download --element|--url` (into the business's artifacts),
  `cookies list|set|clear` (the business's browser profile only), `pdf` (into artifacts), `device <name>|--width/--height
  /--scale/--mobile` — new ops in `src/main/browser/driver.ts` + `service.ts`, exposed as tools and commands.
- **iOS Simulator** (`src/main/sim/simctl.ts`, `xcrun simctl` only): `sim list|boot|shutdown|install <app>|launch
  <bundle>|open-url <url>|screenshot|record start|stop|logs`. Screenshots and recordings go to the business's artifacts.
  Aud A, scope B. Taps/typing come later through a helper; not in this plan.

---

## 13. Phases, order of work and acceptance criteria

Every phase ends with `npx tsc --noEmit -p tsconfig.node.json`, `npx tsc --noEmit -p tsconfig.web.json` and `npx vitest
run` green, new tests for what it adds, and a commit pushed to `feat/cli-first`. QA runs the app only as a separate
instance: `npx electron-vite build` then `HIVE_USER_DATA=$(mktemp -d) npx electron out/main/index.js` (never the real
`~/Library/Application Support/Hive`, never `/Applications/Principia.app`), and stops what it starts. No email, payments,
public posts, Slack messages, vibiz write endpoints or cloud VM changes during QA.

### 13.1 Foundation

Work: `src/shared/commands/*` (types, version, registry with every noun of §11, argv parser), `src/main/commands/`
dispatch, callers, context, tokens, peer (+ `native/peercred`), socket, scope, approvals (+ `ASK_KINDS 'command'`,
`ASK_CHANNELS 'cli'`), requests, audit, limits, paging, events (scoping only), `DDL_COMMANDS` + migration,
`started_by`/`depth` columns; `handle()` in `src/main/ipc.ts` routes through `dispatch` as `founder/ui`; the Phone API
calls through `dispatch` as `founder/phone`; tokens minted for sessions, chat sessions and steps.

Acceptance:
1. `src/shared/commands/__tests__/registry.test.ts`: every `InvokeChannel` (397 today) is the target of a command or in
   `UI_ONLY` with a non-empty reason; no path is duplicated; every `irreversible` command has an `approval`; every
   `list` command has limits; removing a mapping fails `tsc`.
2. `src/main/commands/__tests__/scope.test.ts`: a table test of §4: for each caller kind × each scope, allowed/refused;
   a business agent asking for another business's task id gets `not_found`; a task caller cannot update a task outside
   its tree; General cannot call `keys list` or `memory facts` for any business.
3. `tokens.test.ts`: a token stops working after its owner ends and after 12 h idle (fake clock); a child token cannot
   carry a wider caller or a lower depth; only the hash is in `cmd_tokens`.
4. `peer.test.ts` (fake ps rows + fake peercred): a pid outside the owner's tree is `peer_refused`; the founder token
   from a process under a Principia owner is refused. In the built app, `status --json` (via a socket test client)
   shows `peerCheck: "ok"`.
5. `approvals.test.ts`: an agent's `workflow remove` returns `waiting_for_you` and creates an open Ask kind `command`;
   approving runs it once; denying returns `denied`; no answer by `expiresAt` → `expired`, nothing ran; the phone's
   Needs you list (`remote/views.ts`) includes the card.
6. `requests.test.ts`: the same request id + args twice runs the handler once and replays; other args →
   `request_conflict`; state survives reopening the DB.
7. `audit.test.ts`: every non-UI call writes a row with its caller; a UI read writes none, a UI write writes one;
   `activity undo` of a `business pause` resumes it.
8. `limits.test.ts`: depth 3 refuses `chat start`; the 5th concurrent agent-started session in one business is refused
   while another business is unaffected; spend over the cap becomes a `money` approval; lists default to 50 and
   cursors walk a 120-item list in 3 pages; a 1 MiB result to an agent comes back `truncated: true` under 256 KiB.
9. Running the built app (temp userData): every existing view still loads and works (the UI goes through `dispatch`);
   `ls <userData>/run` shows `principia.sock` with mode `srw-------`.

#### 13.1.1 Foundation as built (where reality differs, and why)

Built: `src/shared/commands/` (types, version, `define.ts` shorthand, `nouns/*`, registry with the compile-time
channel check, `access.ts` coarse matrix, argv parser) and `src/main/commands/` (dispatch, callers, context, tokens,
peer, socket, scope, approvals, requests, audit + `undo.ts`, limits, paging, events scoping, composites, wire, hooks),
`native/peercred/` (the N-API addon). Tests: `src/shared/commands/registry.test.ts`, `src/main/commands/__tests__/`.

Differences from the design above, each on purpose:

- **No `SCHEMA_VERSION` bump.** The command tables (`DDL_COMMANDS`) and columns (`COMMANDS_ADDED_COLUMNS`) are added
  in `healV2Columns` like every table since v2 (Forum, orchestrator, phone): an older build keeps opening the same
  hive.db. A version bump would lock the founder's installed app out of a db a dev build touched.
- **Column names.** `runs` already has `started_by_json` (authoring), so the §8.2 stamp is `cmd_started_by` /
  `cmd_depth` on `sessions` and `runs`. The stamp holds the starting caller's **owner id** (`s_…` / `st_…`), NULL = the
  founder, so `mine` and child-token depth read it directly. It is written by `stampSpawn` right after the insert, from
  the call context (AsyncLocalStorage).
- **Approval cards** are stored like the other non-CHECK kinds: `kind 'command'` / `channel 'cli'` are rows
  `'question'/'mcp'` + `asks.cmd_approval_id`. They survive boot recovery and session end like author and Slack cards.
  A denial or timeout answers `approval_denied` / `approval_expired` (exit 8).
- **Token caller** is resolved from the owner on first use and frozen then (the session row may not exist yet when the
  spawn env is built); parent and depth are fixed at mint from the call context, else from the row's stamp. Tokens are
  minted through the reaper's `tag()` (every session, chat and step spawn already goes through it) and revoked in
  `reap()` (every owner end already does). Startup revokes every owned token (nothing survives a restart yet; the
  runtime phase's daemon changes that).
- **The window (founder/ui)** goes through `CommandLayer.ui()`: results and errors are exactly the handler's, writes are
  audited with their undo, reads are not; nothing is paged or cut for the window (it needs whole results). The UI's own
  request ids (double-click replay) come with the UI phase, when the renderer calls `cmd()`.
- **The phone (founder/phone)** is audited for writes only: it reads to draw its views like the window does, and
  recording those reads would bury the log. Its `newChat` (`sessions:create`) goes through the same path.
- **Order in dispatch:** audience and the coarse scope (`refusal`) run before the args are parsed, so a refused caller
  learns nothing from validation errors. A business caller's own business is filled in before validation where the
  request takes one (top level, or one level down where it is required, e.g. `tasks:create`'s `task.companyId`).
- **One command per channel in the foundation.** Where the design maps two channels to one command with a flag, the
  foundation has two commands: `business overview` (`company:overview`), `business dashboard` (`app:dashboard`),
  `business import-preview`, `cloud keys set`, `cloud phone set`, `cloud pause business`, `business autopilot set`,
  `app providers sign-in-wait|sign-in-code|sign-in-cancel`. The CLI phase may add the flag forms as aliases.
  `request show` is its own noun (`request`). `open-url` is founder-only (`app:openExternal`) until the extras phase
  adds the agent version with its rate limit.
- **Composites built now:** `approval list|show|approve|deny`, `activity list|show|undo`, `request show`,
  `spend limits show`, `agent-context`. Not yet (CLI phase and later): `business show`, `chat result`, `search tasks`,
  the merged `search`, `wait`, `watch`, `terminal read|send|wait`, the browser tool ops, `slack draft|post` tools,
  `workflow schema`, `forum ask|mention|…` tools, `spend limits set` (all built in later phases; the last of them,
  `terminal wait|close`, `agent show`, the merged `search <q>` and `spend limits set`, in the final fix run).
- **Undo** exists for: business pause/archive/autopilot/playbook on+pause, agent pause/resume, schedule enable, Slack
  trigger enable, memory pause, cloud pause (+ per business), task update (previous fields), settings (previous
  values). Others record no undo.
- **Limits settings** are read from the `settings` row `commandLimits` (JSON) directly; there is no Settings UI or
  `spend limits set` yet (built later: founder-only, with undo). A `money` approval past the spend cap, once approved, allows one more cap for that UTC day.
- **peercred packaging:** the addon is not in the asar: `electron-builder.yml` copies it to
  `Contents/Resources/native/peercred.node` (`extraResources`), built by `npm run build:peercred` (also at the end of
  `postinstall`; a failed build leaves `peerCheck: unavailable`, tokens still work). It is plain N-API, so the same
  binary loads in Node (tests) and Electron. `scripts/mac-sign.mjs` signs it with the other nested binaries (it walks
  every Mach-O file under `Contents`).

#### 13.1.2 Foundation after QA (what the QA and review passes changed)

Tests: `src/main/commands/__tests__/qa-foundation.test.ts` and `qa-foundation-2.test.ts`.

- **Every business-owned id resolves.** Scope also resolves Forum ids (`fmsg_`, `fch_`, `fmb_`, `finv_`), worktrees
  (`wt_`: their run's or repo's business), Slack drafts (`sdr_`: their session's / run's / workspace's business) and
  Slack triggers (`stg_`: their workflow's). Ids with no prefix are named by the spec (`idKinds`): a past conversation's
  UUID belongs to the business of the repo its folder is in (`claude_history.cwd` against `repos.path`), else to
  General, so `chat history show|resume` from another business is `not_found`, and `chat history list` keeps only rows
  of the caller's repos. `prof_` stays app-wide; memory ids (`ment_`, `mfa_`, …) live in the store of the business the
  request names, which is checked. Slack content (`slack messages|thread|channels|users|permalink|drafts|draft …|
  trigger …`) needs Slack linked to the caller's business (`slack_workspaces.company_id`); `slack status|company` stay.
- **The peer check trusts the process tree only.** `Reaper.belongsTo` takes the owner's leader, its process group, its
  descendants by parent pid and what the sampler saw there; never `HIVE_SPAWN_ID`/`HIVE_USER_DATA` env tags (anyone
  can set them). A token read from `ps -E` is useless outside its own session's tree.
- **Agents act as themselves.** `forum:*` handlers ask `forum/actor.ts` who acts: the window and the founder's CLI and
  phone are the owner; anyone else is its agent seat (session / run company agent) and without one may read but never
  write; an agent's post never answers a task's question or wakes as a person. `guards.ts`: an agent's `task comment`
  is `by: 'agent'` (`by: 'human'` is refused) and `task update` to `done` / `canceled` is the founder's.
- **Agent routes.** An agent's `workflow run` goes through `AuthorBroker.run` (`agentRoutes['runs:start']`,
  `commands/agentRoutes.ts`): a standing grant pinned to the workflow's content runs it, else the broker's card.
  `workflow run rerun` and `workflow schedule run` by an agent need a `routine` approval.
- **Ops.** `memory vault` and `memory proposals` run as their op (`spec.ops`, `effectiveSpec`): status / aiSettings /
  list read; setPath, migrate, reveal, openInObsidian, accept, reject, edit are the founder's; `setAi` (spend) needs a
  `money` approval from anyone else; every other op is a write (request id, audit, also from the window).
- **Approvals** keep the asker's depth, owner and token (`cmd_approvals.depth|owner_id|token_id`): approving never
  resets the depth limit. A caller with no live agent (a shell terminal) gets one idle, seen `session` agent for its
  card (`askRoot.ts`), so the card reaches Needs you on the Mac and the phone.
- **Request ids.** A refusal before anything ran (`confirm_required`, `limit_reached`) frees the id: the same id with
  `--yes`, or after the limit allows, runs. `request show` finds General's (and every caller's) own requests.
- **Paging.** A cursor carries an anchor (the first row of the first page): lists that grow at the top while paged
  (`activity list`) never repeat a row. Native lists get `limit` (offset + limit, within their schema's max) and page
  on from there.
- **App-wide answers** (`status`, scope `any`) drop other businesses' ids and rows for a business caller.

### 13.2 CLI

Work: `src/cli/main.ts` (argv from the registry, human and `--json` output, exit codes), `principia-cli` entry,
`<userData>/run/bin/principia` launcher written at startup, `build/bin/principia` + `extraResources`, env injection
(§3.2), `agent-context`, `watch`, `wait`, `request show`, the NEW channels of §11 for worktree/terminal (`worktrees:create`,
`diff`, `prCreate`, `prShow`, `sessions:read`, `sessions:send`), generated MCP (`principia mcp`, aliases), the skill file
and generator, version checks (CLI, app; `CloudRuntime.schemaVersion` field).

Acceptance:
1. In a session of the built app (temp userData): `which principia` → `<userData>/run/bin/principia`; `principia
   agent-context --json` parses, has `schemaVersion`, `caller.kind` = `agent` with that business, and **only** commands
   that caller may run (no `keys set`, no `chat answer`, no ui commands); for the founder (paired, §12.4 can be stubbed
   with a test token in this phase) it lists the human commands too.
2. `principia task create "x" --json` then `principia task list --json` shows it; retrying with `--retry-request <same
   id>` returns `meta.replayed: true` and no second task; `principia request show <id>` shows `done`.
3. `principia task list --business <other business>` from an agent exits 5.
4. `principia workflow remove <id>` from an agent exits 3 with an approval id; the card is on the Mac; `principia wait
   --for approval <id> --timeout 2` exits 7; after Deny it exits 8.
5. `principia watch --json` in one terminal prints `ask:updated` / `session:updated` lines for that business only;
   `principia wait --for idle --chat <id>` returns when that chat's turn ends.
6. `principia terminal read <id> --limit 50` returns ≤ 50 lines and a cursor; `terminal send` reaches the pty.
7. MCP: `hq_overview` through the hive server and `principia business list --overview --json` return the same data, and
   a spy test proves both went through `dispatch` (one copy). An old tool name still works (alias test for each family).
8. A CLI built with schema major 2 against the app (test) exits 4 with the hint; minor mismatch warns on stderr.
9. `node scripts/gen-principia-skill.mjs --check` passes; the skill's version equals `COMMAND_SCHEMA`.
10. The token is not in any argv (`ps -ww -o command` of the session's tree contains no `pct_`).
11. The packaged app (`npm run dist`, unsigned) contains `Contents/Resources/bin/principia` and it runs `principia
    --help`.

#### 13.2.1 CLI as built (where reality differs, and why)

- **Composites, not NEW channels.** `worktree create|diff|pr show|pr create`, `terminal read|send`, `wait`, `watch`,
  `chat result`, `search tasks`, `project clone`, `version`, `skills list|get` are composites in
  `src/main/commands/composite/cli.ts` over existing channels and a small `CliHost` (wired in `commands/wire.ts`). No
  new IPC channel was needed, so the window and the CLI still share one handler per action. `terminal create` is a
  second spec on `sessions:create`.
- **General's commands.** `business list --overview` became `business headlines` (the old `hq_overview`); `hq_start_chat`
  is `business ask <business> <prompt>` and `hq_create_company` is `business setup <name> --brief`. `business create`
  stays the founder's empty business. General may read, send to, interrupt, stop, wait on and read the result of any
  chat (`generalAny` on the spec skips the `mine` ownership check for General only). `project add` and `project
  clone` (a folder, or a GitHub clone then `repos:add`) are General commands; `worktree create --from <issue|PR URL>`
  files a task from the GitHub item in the project's business and starts its work (an agent in its own worktree).
- **`--business` takes a name** (or an id). Dispatch resolves it before validation; an unknown name is `not_found`. A
  request that takes its business one level down (`tasks:create`'s `task.companyId`) gets it there.
- **Short forms.** `task create "<title>" --brief …` (a spec `expand()` builds the full request, source `manual`); a
  `--flag '{…}'` value that is JSON is parsed as an object; `search chats|forum|slack|memory <query>` take the query
  as a positional.
- **`wait` flags** are `--for done|needs-you|idle|approval` with `--chat-id`, `--task-id`, `--run-id`, `--agent-id` or
  `--approval`, `--timeout <s>` (max 600). Timeout is `wait_timeout` (exit 7), a no is `approval_denied` (exit 8), an
  expired card `approval_expired` (exit 8).
- **Acceptance 3 answers `not_found` (exit 1), not exit 5.** Another business's id (or name) must never be
  distinguishable from one that does not exist (§4 scope rule, foundation tests); exit 5 stays for commands the caller
  may never run (`keys set` from an agent, keys/memory from General).
- **Acceptance 4 used `task work remove`**: `workflow remove` is founder-only (audience H), so an agent gets exit 5,
  not a card. Any irreversible command an agent may run shows the same card/wait/deny path.
- **`watch`** streams over the socket: the call's reply first, then one JSON line per event the window gets
  (`ipc.onEmit`), filtered by `eventCompany`/`eventVisible`; the server unsubscribes when the client goes. Events with
  no business (`data:changed`) reach the founder and General only, so a business agent sees `session:updated`,
  `ask:updated`, `agent:updated`, … of its own business. A stream is not an MCP tool.
- **Schema is 1.1** (added commands; minor). `CloudRuntime.schemaVersion` is reported by the cloud runtime; comparing it
  on the Mac is left for the Runtime phase.
- **PATH**: the launcher is `<userData>/run/bin/principia` (this build's binary with `ELECTRON_RUN_AS_NODE=1` running
  `out/main/principia-cli.js`, socket defaulted, never a token). The token tagger adds `PRINCIPIA_BIN`, and
  `withCliOnPath` puts it first on PATH in sessions and engine steps (a PATH override cannot go through the tagger).
  The packaged app ships `Contents/Resources/bin/principia` (`build/bin/principia` via `extraResources`).
- **agent-context** lists each command's `usage` and `flags`; `--noun`, `--command` narrow it and `--schemas` adds the
  JSON Schema of the request (zod `toJSONSchema`). `principia mcp` reads it a noun at a time to stay under the 256 KiB
  agent cap; `agent-context` therefore skips the per-second burst limit (never the per-minute one).
- **MCP.** `principia mcp` lists `principia_<noun>_<verb>` for every command the caller may run (an optional request
  is its object: lists take `limit` and `cursor`, writes `request_id`), plus the old names as aliases
  (`hq_overview|start_chat|chat_result|create_company`, `principia_repos`, `hive_repos_list`, `connections_list`,
  `hive_workflow_list`, and every hive tool name below). Inside the app the hive server's `hq_*` tools run through
  dispatch as General (`callHqAlias`, with the broker's abort signal).
- **The hive tool families are registry commands** (`src/shared/commands/hiveTools.ts`): `task_*` (`task get|find|note|
  report|ask|file|handoff|brief-edit|criterion|decide|proof|edit`), `company_*` (`business departments|file-task|
  create-department`), `slack_*` (`slack list-channels|read-thread|find|draft-reply|post|start-session`) and
  `hive_workflow_*` (`workflow schema|repos|profiles|find|get|check|propose|propose-update|start|draft-status|
  run-status`). The broker sends each such call through dispatch as its owner (`gate` -> `callHiveTool`: audience,
  scope, idempotency, audit), and dispatch runs the `@hive.tool` composite, which calls `broker.serve`, the one
  implementation; the CLI runs the same commands from a session. Their input schemas are the tools' own.
  `workflow start`, `slack start-session` and `business file-task` with `start: true` start agent work: they count
  against the §8.2 depth, concurrency and spend limits (`startsAgent`, `startsAgentIf`).
- **The Forum and browser servers are registry commands too** (`src/shared/commands/seatTools.ts`). The
  `principia-forum` server keeps its Forum seat token and the `principia-browser` server its browser grant, but every
  call runs through dispatch as the token's owner (its step, or its session): `forum_*` / `team_*` are `forum seat
  read|post|reply|ask|create-channel|mention|ask-agent` and `forum team activity|usage|board` (composite
  `@forum.tool`, the seat from the step, never the request; `ask-agent` and `mention` wake agents and count against
  §8.2), and `browser_*` are the browser ops (`browser navigate|tabs|snapshot|click|…|cookies list|cookies set`).
  Audit, idempotency, the rate caps (keyed by the token's owner) and the limits apply; the grant's own tabs ride
  along (`bound`), and the browser tool's own answer (its images) goes back to the server as it was (`raw`).
- **Cookie values stay in the window (§14).** `browser cookies list --values` answers only the founder in the Mac
  window; an agent, General, a paired terminal and the phone get names, domains and sizes. General never uses a
  business's browser profile (its sign-ins): its browser ops run in General's own.
- **`principia mcp` in every session**: attached next to `hive` in every claude/codex session's `--mcp-config` (codex:
  `-c mcp_servers`) and every claude/codex step, with the spawn's own token (`commands/mcpAttach.ts`); claude
  pre-allows the read tools. It lists only `principia_*` there (`PRINCIPIA_MCP_ALIASES=0`): the old names stay the hive
  server's. A cloud chat hosts it on the Mac with the rest of its servers (chat/hostedMcp.ts), and the reaper adopts the
  hosted process so the session token's peer check holds.
- **Argv.** A switch (`--enter`, `--cloud`, `--stat`, `--draft`) never takes the next word: the spec's flags say, and for a
  channel command the CLI asks agent-context for the flag types first. Flags a command does not take are `bad_request`
  naming them (zod would strip them); a lone value fills a list flag (`--paths /one`); `--limit` must be a number. Help
  is `--help`, `-h`, `principia help …` or `principia <noun> help`, never a `help` argument. Positional forms:
  `project add <folder>…`, `task comment <id> <text>`, `chat start <prompt> [--project <name>] [--cloud]` (terminal size
  defaults), `task list [--status] [--agent]`.
- **General's limits**: a business named by name (`business ask`, `hq_start_chat`) or by a project (`worktree create`)
  is resolved before the limits step, so concurrency and spend apply. A failed `worktree create` cancels the task it
  filed; a started one returns the worktree, session and run ids and the next command.
- **Waits end with their caller**: `wait` and `chat result` stop when the socket client goes (or the MCP call is
  canceled). The socket answers a client that half-closes after its request.
- **Founder token**: the CLI outside every session reads `<userData>/cli/founder.token` if present and reaches the app
  at its default socket (`socketPathFor(<userData>)`, `HIVE_USER_DATA` for a test instance), so the packaged
  `Contents/Resources/bin/principia` works from the founder's own terminal once a token is there. Inside a session only
  the env's socket is used. `principia login` (pairing, §12.4) is not built yet.
- **Fixer pass (QA 2).** `worktree create` without `--profile-id` starts the default Claude Code profile (else Codex).
  `terminal send` is not `generalAny`: typing into a shell runs commands, so General reaches other businesses through
  `chat send` / `agent ask`. `chat restart|retry|handoff` are `startsAgent` (concurrency and spend apply). Work General
  starts is depth 0 (its child token depth 1), like the founder's. `request_conflict`, `rate_limited` (one row a second
  per caller) and a bad request id are audited. Codex never gets a secret in argv: every codex attacher
  (`engine/codexEnv.ts`) passes secret-looking variables by name (`mcp_servers.<name>.env_vars`) with the values in
  the spawn env; plain settings stay `-c …env.X`. `watch`: at most 4 streams per token, a stream whose client's
  backlog passes 1 MiB (or 1000 lines before its reply) is closed with a last `stream:closed` line (`slow_reader`), and
  an open stream re-checks its token every 15 s (`token_ended`).
- **QA run** (built app, temp `HIVE_USER_DATA`, two shell sessions): `which principia` was the launcher; agent-context
  for an agent and for General; `task create` + `--retry-request` replayed with one task; `request show` done; another
  business by id and by name exit 1; `keys set` exit 5; `task work remove` exit 3 with the card on the Mac; `wait`
  exit 7, then after Deny exit 8; General filed a task in another business by name, read headlines, listed chats and
  searched; `principia mcp` listed 178 tools and a `tools/call` worked; `watch` streamed `data:changed` to General; no
  `pct_` in the session's `ps -ww` argv.
- **Acceptance 11 passes.** `npm run pack:dir` (unsigned, the same electron-builder config as `npm run dist`) gives
  `release/mac-arm64/Principia.app` with `Contents/Resources/bin/principia` (and `Contents/Resources/native/
  peercred.node`); `principia --help` runs from it and prints the nouns at commands 1.5.

### 13.3 Runtime

Work: backups (`src/main/db/backup.ts`, better-sqlite3 `db.backup()`, hourly when changed + before migrations/restores,
keep 24 hourly + 14 daily, `integrity_check` on each copy, every SQLite file under userData) and `backup
list|create|verify|restore` (restore: marker file, quit, swap at startup in `src/main/db/index.ts` before opening, the
current DB kept as `pre-restore-<ts>.db`); the session daemon (`src/daemon/main.ts`, detached
`ELECTRON_RUN_AS_NODE`, socket `<userData>/run/daemon-v1.sock`, holds PTYs and chat CLI processes with 2 MB ring
buffers via `tailBuffer.ts`; `SessionManager`/chat sessions spawn through a `ProcessHost` interface with in-process and
daemon implementations; the reaper skips owners the daemon holds; idle exit after 10 min with nothing live); restore
after a restart (reattach) and staggered wake-up after a crash (`interrupted` sessions resume 2 at a time, 5 s apart,
the founder's open chats first, paused businesses skipped, `serve restore pause|resume`); `principia serve` (the same
binary with `--headless`: no window, no dock icon, single-instance lock; opening the app while it runs shows the window
of that process) and `serve service install|status|uninstall` (`~/Library/LaunchAgents/ai.vibiz.principia.<hash of
userData>.plist`, `launchctl bootstrap gui/<uid>`); the VM setting `cloud.serveOnVm` (default false, founder only,
not switched on); Web Push for approvals through the cloud control plane (`src/cloud/control/push.ts`, VAPID; only the
title and the ask id travel) when the cloud is linked; the `principia` client on cloud chat VMs forwarding over the chat
socket like hosted MCP.

Acceptance:
1. `backup.test.ts`: a backup is a valid DB that passes `integrity_check`; retention keeps 24 + 14; restore swaps on
   next start and keeps the previous file. In the built app (temp userData): `principia backup create` then `backup
   list` shows it; `backup restore <id> --yes` restarts into the restored data.
2. With a terminal and a chat running in the built app (temp userData), quitting and relaunching the app reattaches
   both with their scrollback; `principia daemon status` shows them.
3. Killing the daemon (`kill -9`) marks sessions `interrupted`; relaunch resumes them 2 at a time ≥ 5 s apart (log
   timestamps); `serve restore pause` stops it.
4. `HIVE_USER_DATA=<tmp> principia serve` runs with no window and answers `principia status`; `serve service install`
   writes a plist with the userData hash in its label, `status` shows it running, `uninstall` removes it (QA uninstalls).
5. `cloud.serveOnVm` exists, is false, and no test or QA step calls the VM.
6. `push.test.ts` with a fake sender: an approval sends exactly `{title, askId}`; nothing is sent when the cloud is not
   linked.

#### 13.3.1 Runtime as built (where reality differs, and why)

Built (commits on `feat/cli-first`, command schema **1.2**):

- **Backups** (`src/main/db/backup.ts`): a backup is a folder `<userData>/backups/bk_<UTC stamp>-<rand>/` with a copy of
  `hive.db` and `memory.db` (SQLite online backup through the app's own connection, so a copy taken mid-write is whole)
  and `manifest.json` (reason, sizes, fingerprint, app version, note). Every copy passes `integrity_check` or the whole
  backup is removed and the call fails. Hourly (first check 2 min after start) only when the fingerprint (mtime + size of
  each db and its WAL) changed; `HIVE_NO_BACKUPS=1` turns the loop off. Rotation: the newest 24 hourly plus the newest
  of each of the last 14 days, and the newest 10 of each of manual / pre-migration / pre-restore.
  - *Differs:* `passport-index.db` is not backed up: it is an index rebuilt from the vault. Chromium's own `.db` files are
    not Principia's data.
  - *Differs:* the pre-migration copy is `VACUUM INTO` (synchronous: nothing may run between it and the migration), of
    hive.db only, in `openDatabase` when `schema_version` is behind. The existing `Hive-backups/hive.pre-company.*` copy
    stays as it was.
  - *Differs:* "the current DB kept as `pre-restore-<ts>.db`" is a backup of kind `pre-restore` instead of a loose file,
    so it is listed, verified and restorable like any other: a restore can be undone with `backup restore <that id>`.
  - Restore: `backup restore <id> --yes` (X delete; the founder's CLI needs `--yes`, an agent can never reach it) checks
    the backup, writes `<userData>/run/restore.json`, answers, and restarts the app 0.6 s later (`app.relaunch()`, same
    argv, so a headless instance comes back headless). Under the LaunchAgent (`XPC_SERVICE_NAME` or the plist's
    `HIVE_SERVICE_LABEL` is this data folder's label) it does not relaunch itself: a relaunched process is in the job's
    process group and dies with it, and a clean exit is never restarted (KeepAlive SuccessfulExit false). It closes
    hive.db and exits 75 instead, and launchd starts it again at once (QA run: back and answering 5 s later, restore
    applied). At start, before any database is opened (`index.ts`),
    `applyPendingRestore` keeps what is there as a pre-restore backup, swaps the files (removing stale `-wal`/`-shm`),
    removes the marker whatever happens (a restore that cannot be done never loops the app) and writes
    `run/restore-result.json`, shown by `backup list`. Sessions that were "running" inside the restored backup are not
    brought back (their rows are from the backup's time).
  - The restore keeps the **request records** (§6): the finished `cmd_requests` rows of the hive.db being replaced (the
    restore's own among them) are written into the restored one (the newer record wins; the table is created when the
    backup predates it; `waiting` rows are not carried, their approvals are the backup's). So `backup restore <id> --yes
    --retry-request <rid>` after the restart replays the first answer (`meta.replayed`) instead of restoring, restarting
    and rolling back a second time, and any call made after the backup was taken still never runs twice.
    `restore-result.json` says how many (`requestsCarried`).
  - The restore never rolls back **what was revoked or decided** (`carrySecurity`): a phone (`phone_devices`) or command
    token (`cmd_tokens`) that is revoked now, or no longer exists, is revoked in the restored data too (a lost phone
    the founder revoked can never act as the founder again after a restore); an approval decided since the backup is
    written back as decided (its Ask card closed), and one pending only in the backup is expired. Keys removed since
    (`secrets`, `company_secrets`, `connector_secrets`) are **not** removed again (a restore may be meant to bring one
    back): they are listed in `restore-result.json` `security.keysBack`, and the restore's reply says so. When the data
    being replaced cannot be read, every phone and token of the restored data is signed out. Both carries go into the
    copy before it is swapped in, so a carry that fails leaves the data as it was. As a second guard, approving a card
    whose request record already finished replays that outcome instead of running the call again
    (`Dispatcher.runApproved`).
  - `backup verify <id>` of a backup that fails its check is an error (`conflict`, exit 1) naming each file's problem,
    so `backup verify <id> && …` stops there.
- **Sessions come back** (`src/main/runtime/wake.ts`, columns `sessions.interrupted_at|interrupted_reason|
  interrupted_open|wake_state|wake_note|resumed_as`, added like the other command-layer columns, no SCHEMA_VERSION bump):
  a quit marks the live sessions (and whether each was on screen) before they are stopped; a crash is found at the next
  start (`Store.recoverSessions`). The wake queue brings back what was interrupted in the last 24 h (at most 20) with the
  session's own Restart (Claude/Codex conversation resumed, terminal scrollback kept above "— restarted —"), 2 at a time,
  5 s apart: open panes first, then General's chats, then the newest; paused businesses skipped; the interrupted row is
  removed and the window swaps the new session into its place (`session:updated` with `resumedFrom`, never stored).
  Just before each restart the queue reads the row again and skips it (state shown in `serve restore status`, row
  left as it is) when it was removed, is no longer pending, is running, or when a live session already holds its agent
  conversation: two processes never resume the same Claude/Codex conversation (and `SessionManager.create` refuses,
  `conflict`, to resume or start a conversation a live session already holds). **Task work** (`sessions.task_id`) is
  not brought back by the queue: its task is parked as interrupted and the founder's Retry resumes its conversation
  once, through the task (the queue would orphan the task's run). `sessions:restart` and
  `sessions:handoff` (the window, the phone, `principia chat restart|handoff`) mark a waiting row `skipped` ("restarted
  by hand", `resumed_as` = the new session) so the queue leaves it alone.
  `serve restore pause` holds across restarts (meta `wake_paused`) until `resume`. Settings `resumeSessions` (default
  true) turns it off; the quit dialog now says the sessions come back.
- **`principia serve`** (`src/main/runtime/serve.ts`, `src/cli/serve.ts`): the same binary with `--headless` (or
  `PRINCIPIA_HEADLESS=1`): no window, no Dock icon, no menu bar icon, no "Quit?" dialog (SIGTERM quits). Opening
  Principia while it runs hits the per-data-folder single-instance lock and shows that process's window (Dock icon
  back). `principia serve` runs it in the terminal; `--detach` starts it in the background (output in
  `<userData>/logs/serve.log`) and returns once it answers. `serve service install|status|uninstall` writes
  `~/Library/LaunchAgents/ai.vibiz.principia.<sha256(userData)[0..8]>.plist` (RunAtLoad, KeepAlive on a crash only,
  `HIVE_SERVICE_LABEL`, `HIVE_USER_DATA` only when set), then `launchctl bootout`, waits until `launchctl print` no
  longer finds the old job (bootout is asynchronous; a bootstrap before that fails with "5: Input/output error"), and
  `bootstrap gui/<uid>` (retried while launchd is still tearing down), so installing again replaces a running service; `status` reads `launchctl print`
  and pings the socket; `uninstall` boots it out and removes the plist.
  - **serve.log stays bounded.** Headless, log lines go to `main.log` only (rotated at 10 MB at each start), not to
    stdout/stderr, which are `serve.log` under both `--detach` and the LaunchAgent. `serve.log` (now only what Electron
    or a crash prints) is cut at 5 MB: moved to `serve.log.1` and emptied in place (the running app and launchd hold it
    open in append mode, so writes carry on at its start) by `serve --detach` before it starts the app, at every
    headless start, and hourly while it runs.
  - *Differs:* `serve` and `serve service …` are **CLI-local**, not registry commands: they start or install the app, so
    they cannot go through it. They are refused inside any Principia session (exit 5). `serve restore status|pause|
    resume`, `backup …` and `daemon status` are registry commands (H, F).
  - *New:* `principia status` with **no token** gets an anonymous answer (`src/main/commands/publicStatus.ts`): running,
    app version, schema, pid, headless, peer check. Nothing else; every other command still needs a token. This is how
    `serve --detach` and `serve service status` know the app is up before pairing exists.
  - *New, dev/QA only:* a **dev** build started with `HIVE_DEV_FOUNDER_CLI=1` writes `<userData>/cli/founder.token`
    (0600, 1 day) so QA can run founder commands from a plain terminal until §12.4 pairing exists. Never in a packaged
    app; the peer check refuses that token inside any session.
  - **The peer check and processes that leave their session** (`Reaper.escapedOwner`, `peer.ts`): QA showed that a
    session's process could fork away (`( nohup sh -c '…' & )`: launchd adopts it), drop `HIVE_SPAWN_ID` and its token,
    read the founder token file and act as the founder. Beyond the tree, the founder's token is now also refused when
    (a) the caller's controlling terminal is a live session's (a detached `nohup` keeps it), or (b) nothing in the
    caller's ancestry has a terminal and its topmost ancestor was adopted by launchd while not being something launchd
    starts itself: an app bundle or a system daemon, judged by the executable it really runs (`lsof` txt), not its
    argv (a double fork + `setsid` out of a session). The founder's terminals, an app's agent (Claude, Raycast) and
    system daemons still work. An app's binary run as a script (`ELECTRON_RUN_AS_NODE` in its env at all: Electron runs
    any non-empty value as node, `=0` and `=' '` included, and `ps -E` cannot tell an empty value from a space) is an
    interpreter, not an app launchd started (QA fixes, §13.3.2).
    *Residual, stated plainly:* a process of the founder's own user that reads a token file
    and has the OS start a new terminal or app for it (`open -a Terminal script`, `osascript`, a LaunchAgent it writes)
    looks like the founder to the kernel; no peer check can tell. §12.4's paired token must therefore not be a plain
    file readable by every process of the user: keep it in the Keychain behind an access rule, or ask on the Mac for
    founder-only commands (restore, keys) as the approval cards do.
- **`cloud.serveOnVm`** is the setting `serveOnVm` (default false, founder only through `app settings set`); nothing
  reads it to turn anything on, and no test or QA step calls the VM.
- **Found by running it:** a status update scheduled by a session ending during the quit ran after `will-quit` closed
  hive.db; the throw opened Electron's modal error box, which a headless process can never dismiss, so SIGTERM hung.
  Fixed in `Hive.statusChanged`.

Not built in this phase (remaining, exactly):

1. **The session daemon** (`src/daemon/main.ts`, `ProcessHost`, `daemon-v1.sock`, 2 MB ring buffers, reattach): *built
   afterwards on `feat/session-daemon`, see §13.3.2; what follows is how this phase left it.* PTYs
   still live in the app process. "Survive a restart" is therefore *resume*, not *reattach*: the agent's conversation
   and the terminal's scrollback come back, but a process running inside a terminal (a dev server, a long build) is
   stopped at quit and is not running after it. Doing it needs `SessionManager.create` to become async (its PTY's pid
   is used synchronously by the reaper, tokens and the row) and the chat hub, live hooks, memory grants and tokens to
   survive the app process; `daemon status` reports `host: "in-app"` until then. Acceptance 2 ("reattaches both")
   is met as "both come back with their scrollback"; acceptance 3's `kill -9` is of the app (there is no daemon). Too
   large to do safely in this phase: it moves every live session, its token and its hooks into a second process and
   changes the quit, crash and update paths of an app the founder uses all day; it needs its own phase with its own QA.
2. **Web Push for approvals** (`src/cloud/control/push.ts`, VAPID, `push.test.ts`): not built; approval cards show in
   Needs you on the Mac and in the phone's views as before.
3. **`principia` on cloud chat VMs** forwarding over the chat socket: not built.
4. **The Mac comparing the cloud runtime's `schemaVersion`**: the runtime has it (`CloudRuntime.schemaVersion`), but the
   control plane's workspace summary does not send it and the Mac does not read the summary in main yet.
5. **The VM running `principia serve`** behind `serveOnVm`: only the setting exists (off).
6. **`app update restart` under the LaunchAgent**: Squirrel.Mac's ShipIt relaunches the updated app itself, outside
   the launchd job and without `--headless`, so after an update the app runs with its window and is not supervised by
   launchd until the next login (or `serve service install`). Not changed: dev builds cannot update, so it cannot be
   run here; doing it needs the updater to install without relaunching and a `launchctl kickstart` once ShipIt is done.
7. Not verified: the packaged build (`Contents/Resources/bin/principia serve`, a LaunchAgent pointing at
   `/Applications/Principia.app`); only the dev build was run. The window shown by opening the app while headless
   runs was not seen on screen (screen capture shows no app windows in this environment); the code path is the
   existing `second-instance` → `windows.show()`.

QA run (dev build, `HIVE_USER_DATA` a temp folder, `HIVE_DEV_FOUNDER_CLI=1`; the founder's data and
/Applications/Principia.app untouched; everything started was stopped):
`serve --detach` → `status` answers, log says "headless: no window"; `backup create` → `backup list` shows it;
`app settings set --tone plain`, `backup restore <id>` → exit 1 `confirm_required`, `--yes` → the app restarted
headless into the backup (tone back to playful, a pre-restore backup listed); a Claude chat and a shell (with
`echo QA-MARKER-123`) → SIGTERM → relaunch → both back, the shell's scrollback has the marker above "— restarted —";
5 sessions + `kill -9` → back at 04:40:08 (2), :13 (2), :18 (1); `serve restore pause` + `kill -9` → nothing came back
until `resume`; `serve service install` → `status` running, `kill -9` → launchd restarted it → `uninstall` removed it.
Fixer re-run (same setup): `backup restore <id> --yes --request-id qa-restore-0001`, then after the restart
`--retry-request qa-restore-0001` → `replayed: true`, no second restart, one pre-restore backup, `requestsCarried: 2`;
a corrupted backup's `backup verify` → exit 1 (`conflict`); `serve.log` 0 bytes after the headless run and its restart
(every line in `main.log`).

#### 13.3.2 The session daemon as built (`feat/session-daemon`)

Terminals and agent chats now survive a quit, a crash or an update of the app, the way Orca's terminal daemon does.

- **The process** (`src/daemon/main.ts`, built as `out/main/session-daemon.js`): the app's own binary run as node
  (`ELECTRON_RUN_AS_NODE=1`), detached in its own session and process group, cwd = the data folder. Its env is the
  app's without anything that would make it look like a session or the app (`HIVE_SPAWN_ID`, `HIVE_USER_DATA`,
  `PRINCIPIA_TOKEN`, `PRINCIPIA_SOCKET`, `HIVE_DEV_FOUNDER_CLI`, Electron's switches, the LaunchAgent label;
  `launch.ts`). It takes the data folder on its argv, logs to `<userData>/logs/daemon.log` (cut at 5 MB), ignores
  SIGHUP and SIGPIPE (a terminal or parent going away never stops it), and stops with everything it holds on SIGTERM.
  It loads everything it needs at start (node-pty, the peer addon), so an update that replaces the bundle under it
  never pulls a file from under it. In the packaged app it runs from `app.asar.unpacked` with its chunks
  (`electron-builder.yml` asarUnpack); node-pty is loaded through `app.asar` (`src/daemon/ptyPath.ts`), because
  loaded from the unpacked copy node-pty looks for `app.asar.unpacked.unpacked/…/spawn-helper` and every pty spawn
  fails (found by running the `pack:dir` build).
- **The socket**: `<userData>/run/daemon-v1.sock`, 0600 in a 0700 folder (umask while binding, then chmod), and
  `run/daemon-v1.json` (pid, version, build, protocol). When the path is too long for a unix socket (macOS ~100 bytes)
  it moves to `$TMPDIR/principia-<hash of userData>/daemon-v1.sock`, still one per data folder. A second daemon for the
  same folder refuses to start while one answers. Every daemon is keyed to its own data folder, so a test or QA
  instance's daemon can never reach, attach to or stop the installed app's.
  - **Only its own folder's daemon** (QA): the app compares the daemon's hello `userData` with its own data folder,
    both through `realpath`. A daemon of another folder that answers on its socket path (a `run/` symlinked to another
    instance's, a stray socket) is closed at once: never listed, retired or discarded, nothing is launched over it, the
    app's spawns run in-app and `lastError` says why. (Before, a second instance whose `run/` was a symlink to the
    first's took that daemon's sessions "back", found no rows for them and killed them.)
  - **Peer check** (`src/daemon/peer.ts`, LOCAL_PEERPID through `native/peercred`): another user is refused, and so is
    any process inside a session the daemon holds (its descendant, a process tagged with this data folder, a process on
    a held terminal's tty), anything running as a script (`ELECTRON_RUN_AS_NODE` in its env at all: Electron runs any
    non-empty value as node, `=0`, `=false` and `=' '` too), any executable other than the app's own, and anything detached from
    every terminal whose topmost ancestor launchd adopted and does not start itself (a shell or interpreter left behind
    by a double fork + `setsid` out of a session, as the reaper's `escapedOwner` for the founder's token; the app itself
    passes: launchd starts it, or a terminal or an app such as Claude or Finder is above it). An agent can therefore
    not drive the daemon (write into another session, read its rings and spawn envs) by leaving its session's tree.
    Without the addon (a dev build that did not build it) the socket's mode is the guard and the log says so.
    - *Fixed (QA):* both "is it a script?" checks skipped `ELECTRON_RUN_AS_NODE=0`, so `env -i
      ELECTRON_RUN_AS_NODE=0 <Principia> probe.js` double-forked out of a session was accepted: it listed every held
      process's env (raw `PRINCIPIA_TOKEN`s) and typed into another session's shell; in a dev build with
      `HIVE_DEV_FOUNDER_CLI` the same escape got the founder's token answered. One shared check now
      (`reaper.ts runsAsNode`).
    - *Fixed (QA, second pass):* that check still read a value starting with whitespace (`ELECTRON_RUN_AS_NODE=' '`, a
      tab, `' 1'`) as empty, but Electron runs node mode for it; an escaped `env -i ELECTRON_RUN_AS_NODE=' ' <Principia>
      probe.js` was accepted again (it listed a held shell's token and typed into it). `ps -E` joins the env with
      spaces, so an empty value and a space cannot be told apart: the variable's name in a process's env at all now
      makes it a script, for the daemon and for the founder's token. The app never runs with it (`launch.ts` drops it
      from the daemon's env; the app logs a warning when it was started with it, since its own daemon then refuses it
      and its sessions wait, see Start).
    - *Residual, stated plainly:* `ps -E` reads the env strings a process started with, from its own memory. A script
      that loads a native addon of its own can overwrite them after it starts; the kernel keeps no other copy. Reading
      them through `KERN_PROCARGS2` in the addon would read the same memory, so it would not close this.
    - *Residual, stated plainly:* the same as §3.3.1's for the founder's token. A process of the founder's user that
      has a fresh Principia started with a debugger (`--inspect-brk`; Playwright drives the packaged app through it in
      `e2e/packaged.spec.ts`, so the `nodeCliInspect` fuse stays on) or, in a dev build, Electron with another app
      folder, is Principia's executable running as an app and cannot be told apart by the kernel. `NODE_OPTIONS` is
      already ignored by a packaged Electron (all but two options). Turning the inspect fuse off for releases only
      would close the first.
- **Protocol v1.1** (`src/daemon/protocol.ts`): NDJSON, 8 MB per line. The client says `hello {proto, minor, app, role}`;
  the daemon answers `hello {daemon: "<version>+<build>", proto, minor, features, minClientProto, retiring}` or closes
  with a reason (another major). Then `req {id, m, p}` → `res`, `cast` (no answer), and events `ev {proc, s, at, d}` /
  `exit`. Methods: `status`, `spawn` (pty or pipe), `list`, `attach {from}`, `detach`, `write`, `end` (stdin),
  `resize`, `signal {sig, group, release}`, `release`, `mark`, `meta`, `hold`/`unhold`, `retire`, `shutdown {kill}`,
  and (minor 1, features `attach-chunks`, `release-on-exit`) `attach {max}` + `read {ring, from, max}`. Each
  process has a 2 MB ring for its pty output or stdout, 256 KB for stderr and 256 KB recording what the app wrote to
  its stdin, all with monotonic offsets: attach replays from an offset, and the app marks the offset it has logged
  (every 2 s and at quit) so a reattach appends exactly what the app missed. An exited process stays listed (code,
  signal, rings) until the app releases it or for 24 h; a process the app discards (`signal` with `release: true`) is
  forgotten as soon as it ends.
  - **Bounded replies** (QA): JSON writes a control byte as `\u00XX` (6 units), so a 2 MB ring of binary output (an
    agent `cat`ting a binary) made one ~12M-unit attach reply, over the 8 MB line limit: the app's reader dropped the
    connection. A 1.1 daemon sends at most 512K units of each ring per reply (`attach {max}`) and the app reads the
    rest with `read` before it primes the proxy (worst line ~3M units). An app talking to a 1.0 daemon (a retired old
    build) gets the whole rings as before.
- **Hosts** (`src/main/host/processHost.ts`): one `ProcessHost` interface, `InAppHost` (node-pty / child_process in the
  app, as before) and `DaemonHost` (`daemonHost.ts`, proxies `RemotePty` / `RemoteChild` in `remote.ts` that are a
  `PtyLike` / `ChildLike`). Settings `sessionHost` picks the host for new sessions, default `'daemon'`
  (`HIVE_SESSION_HOST=in-app` or `HIVE_SMOKE=1` force in-app; a daemon already running is still taken back). Plain
  panes (shell, Codex or any CLI in a terminal) and local Claude chats (the stream-json CLI and terminal mode) run in
  the daemon. When no daemon answers a spawn falls back to in-app (that session ends with the app, as before) and the
  daemon is started again.
  - *Differs:* `SessionManager.create` stays synchronous. A daemon pty's pid is 0 until the daemon answers
    (`whenSpawned`); the reaper registration and the row's pid follow then, `killGroup` refuses pid ≤ 1 (never the
    app's own group). The row says where it runs (`sessions.host`).
  - *Differs:* cloud chats (their process is the cloud link) and Codex app-server chats (their state cannot be rebuilt
    from a replay yet) stay in-app: a quit stops them and the wake queue brings them back, as before.
- **Chats** (`chatHub.ts`, `chatSession.ts`, `chatReplay.ts`): the daemon holds a chat's state for the app (`hold`:
  how to start its CLI again, its conversation, mode, model, permission mode), updated when it changes. Taken back, a
  chat is rebuilt without starting a process: its items from Claude's transcript, then from the daemon's stdout ring
  the turn still running (lines after the last `result`, minus what the transcript already has, counted per message
  content block, and minus replayed user lines it has), the `initialize` answer for its menus (from the stdin and
  stdout rings), permission / question / plan requests already answered from Principia shown as answered (their
  answers are in the stdin ring) and the open ones asked again. The stream then goes on from where the ring ends (an
  unfinished last line seeds the parser). A chat that was asleep comes back asleep; one in terminal mode gets its pty
  back. Request ids carry a per-process random prefix so a reattached chat never reuses one.
- **Start** (`src/main/host/wire.ts`, `reattach.ts`): right after the Hive object, before memory, the app connects (10 s
  cap). `keep` = the sessions a daemon still holds whose rows are running. Boot recovery leaves them alone:
  `recoverSessions(keep)`, memory grants and their spawn files stay open (SQLite and vault backends), their live dirs
  stay and their old live tree ends quietly ("Principia restarted", not "Hive quit"), and the command layer does not
  revoke their tokens. Once the session manager and the chat hub exist, each held session is taken back: the newest
  live process attached from its mark (log + what it printed meanwhile; the same row, token, memory grant and live dir
  reopened to read only new hook lines), a session whose process ended while the app was away is ended normally (its
  last output logged, exit code kept, leftovers reaped, token revoked: not "interrupted"), a process whose session is gone
  is stopped, and one that cannot be taken back is marked interrupted for the wake queue.
  - *Its live root starts where it was* (QA: idle chats read "Working…" after every restart until their next turn,
    in the sidebar, the status bar count, the Phone API's `/now` and `/chats`, and `principia wait --for idle` never
    met). The reattach used to start a fresh root (`starting`), tail the live dir from its end, and a held CLI fires no
    new SessionStart. Now `bootRecover` keeps each kept session's root as it read (`LiveStore.takeRestarted`), and the
    reattached root starts from it (`SessionLive.resumeAfterRestart`): idle stays idle, a finished turn waits for the
    founder (its last words, `seen` as it was, no new "finished" notice), working stays working. A terminal waiting at
    a permission prompt reads Needs you again: its TUI still blocks there and fires no new hook, so `bootRecover` keeps
    the old root's open `pty` permission asks with its prior (`PriorRoot.asks`; the old rows are canceled with their
    root) and `SessionLive.reopenPtyAsks` asks them again on the new root (same tool, input and title; one "needs you"
    notice), where the hooks that follow (PostToolUse, Stop, typing in the pane) close them as before (QA: such a
    terminal read "Working… / Thinking" with no ask after a restart). Its card and the phone answer it as before: the
    reattached `SessionLive` starts its screen (the A9 guard's and the phone's view) from the scrollback it was taken
    back with (log tail plus `missed`, cut at the last full clear, last 16 KB; no quiet timer, so no second ask), since
    a blocked TUI draws nothing new (QA: Allow failed with "The prompt changed" and the root read working). Needs you on a chat's canceled ask, or on a prior
    with no kept ask, reads working until the chat reopens it. A chat's own turn, replayed from the daemon's rings, has the last word (idle or asleep,
    working, Needs you), and the requests it reopened while being taken back, before its root existed, become its
    Needs-you asks (`ChatHub.liveReady`). The live bridge keeps where it read each session's `events.jsonl`
    (`events.offset` in the live dir, the end of the last whole line read), so a reattach reads what the session's
    hooks wrote while the app was away (a terminal whose turn ended then reads idle) and nothing twice; a live dir
    without one (an older build) is read from its end as before. Plain shells have no live root.
  - *No line twice after a crash* (QA: after a kill -9 of the app one shell line could show twice in the reattached
    scrollback). The app wrote output to the session log at once (16 ms) but sent its `mark` only every 2 s, so a crash
    in between left the log holding output past the mark, and the reattach appended everything since the mark again.
    The mark is now the position the log has (not what merely arrived), and carries the log's length then
    (`mark {at, log}` → `ProcInfo.markLog`); a reattach (or `finishAway`) cuts the log back to that length before
    adding what the process printed since the mark. An older daemon or app sends no length: nothing is cut (as before).
  - *A daemon that lives but does not answer* (QA): the app gave the hello 2 s and then took the daemon for absent, so
    a daemon stopped for a moment (a loaded or swapping Mac) or one that refused the app lost every session: boot
    recovery marked them interrupted, the wake queue started copies in-app (the same Claude conversation ran in two
    CLIs), a second daemon was launched, and the next quit's sweep SIGKILLed the daemon's processes. Now a daemon that
    is there but slow gets more tries with growing timeouts (`startPatienceMs`, 6 s). Every daemon writes which sessions
    it keeps to `run/daemon-v1-<pid>.sessions.json` (0600; rewritten on each change, removed when it exits). A daemon
    whose pid lives (and whose command line is this folder's `session-daemon.js`) but that gave no list, or refused the
    app, is *pending*: its sessions with running rows join `keep` (not recovered, not resumed, grants, live dirs and
    tokens kept), no second daemon is launched over it (new sessions run in-app meanwhile), and the app keeps trying
    (1, 2, 5, then every 10 s). When it answers its sessions are taken back as at start and it becomes the daemon new
    sessions go to; only when it is gone are they reported lost (interrupted, brought back two at a time). The same
    applies when the 10 s start cap runs out.
    - *Fixed (QA):* the command layer's boot sweep kept only the sessions already taken back, so a pending session's
      token was revoked at start and `principia` inside it failed with `token_expired` for the rest of its life once
      its daemon answered. The sweep now keeps the pending ones too; a pending session that ends without being taken
      back (its daemon gone, it ended while the app was away, or the daemon no longer holds it) leaves `pending` and
      its token is revoked then (`onPendingEnded` → `revokeOwner`); a resumed copy gets a fresh token.
    - *Fixed (QA):* on the answer path (`followPending`) the ids were settled twice (`settlePending` inside
      `pendingEnded`'s own `settlePending`), so the second found nothing and `onPendingEnded` never fired there: a
      pending session the daemon no longer held when it answered (or whose take-back threw) was marked interrupted but
      kept a live token. Each answer now settles its ids once and reports what it did not take back (finished,
      interrupted, no longer held), whose tokens die; one taken back keeps its token.
  - *Its old pid is never reaped* (QA): that exit can be up to 24 h old and macOS reuses pids within hours, so the pid
    may now be the founder's editor or another session's process. `finishAway` hands it to the reaper as an exited
    leader with its exit time (`exitedRoots: [{pid, at}]`): never the pid itself or its group by number; only the
    processes still in its old group, only while no process holds that pid, and only when one member of that group
    started before the exit, each signalled by pid, plus the session's tagged leftovers as always.
    - *Fixed (QA):* "no process holds the pid" alone does not make a group the session's: once the old group empties,
      the number can go to a process that makes a group and exits (every Chromium or Electron app's crashpad handler,
      `cat f | less`), leaving an unrelated leaderless group of that id. A member that started before the exit kept the
      id taken the whole time, so the group is still the session's; otherwise nothing is taken by group (`ps` start
      times are to the second, so a doubt counts as "after"). Without an exit time only tagged leftovers are taken.
  - *A process that exits between the app's `list` and its `attach`* (QA): the daemon sent its exit only to the
    connections attached at the time, so it was reattached as running with an exit that never came and a token that
    never died. Now the attach snapshot decides: when it says the process ended, the session is ended like one that
    ended while away (last output logged, exit code, released, token revoked), a chat's CLI leaves the chat asleep, and
    a proxy primed on such a snapshot delivers that exit itself.
- **Tokens and the peer check**: a session's token is the same row in `cmd_tokens` (hash only); the held process's pid
  is registered with the reaper again, so the command socket's peer check finds the caller in that session's tree and
  the token keeps working; it still dies when the session ends (`reaper` → `revokeOwner`). The founder's token stays
  refused from inside a held session: the tree, the env tag and the tty checks hold whatever the parent is, and a
  process with no terminal under the (scripted, launchd-adopted) daemon counts as detached from a session.
- **A dropped connection is not a dead daemon** (QA): when the app's connection to a daemon closes unexpectedly, every
  proxy on it is suspended (input queued, a spawn whose reply was lost not failed) and the app reconnects to the same
  socket while the daemon's pid lives (0, 0.2, 0.5, 1, 2, 3 s; a different pid answering there means the old one is
  gone). Reconnected, each process is attached again from the offsets the app has, so output printed meanwhile arrives
  once, queued input goes out, and an exit that happened meanwhile is delivered. An attach in flight (boot reattach)
  waits for the reconnect and is asked again there; `discard` goes to the new connection too. Only when the daemon is
  really gone (pid dead, or nothing answers after the tries) are its sessions reported lost. (Before, any drop marked
  every process lost: the reaper SIGKILLed trees still running in the daemon, and during boot reattach the sessions not
  yet taken back were marked interrupted while their processes ran on unowned, so the wake queue started copies.) The
  `onLost` handler is registered before the boot reattach, so a daemon that dies during it is handled the same way.
- **The daemon going away** (`kill -9`): its ptys hang up and its chat CLIs see stdin close. The app marks those
  sessions interrupted (crash) and, once a fresh daemon answers, the wake queue brings them back two at a time, five
  seconds apart (`WakeQueue.more`). A chat whose daemon went away ends instead of restarting its CLI itself, so the
  conversation never runs twice. Never during a quit (`WakeQueue.stop`).
- **Quit**: Settings › General › "Keep agents running when Principia quits" (`keepAgentsRunning`, default on). On: the
  sessions the daemon holds are let go (their output logged and marked), not killed; the "Quit?" dialog counts only the
  sessions a quit stops (so with only kept sessions it asks nothing), `markQuit` leaves them out, the quit's reaper
  sweep skips their trees (and always everything this folder's daemon runs, taken back or not: `reaper.ts daemonOwned`,
  its descendants and the groups they lead; nor are those listed as leftovers), and the updater's "work in progress" count leaves them out (an update restart does not wait
  for them). Off: a quit stops them as before (marked to come back at the next start), then an idle daemon is told to
  exit. A daemon exits after 10 minutes with no app connected and nothing kept for it: no live process, no exited
  process the app has not released, no hold (QA: before, only live processes counted, so 10 minutes after a session
  ended while the app was away its last output and exit code were gone and it came back "interrupted", and chats
  asleep at quit lost their hold). Exits nobody takes are kept 24 h, holds 7 days; then it may go.
- **Update handover** (§13.3 "an app update must reattach to a previous-version daemon or hand over"): a daemon's name
  is `<app version>+<build>` (build = mtime + size of its script). At start the app connects to every retired socket and
  to the main one. A daemon of the same protocol major but another build is asked to `retire`: it moves its socket aside
  (`daemon-v1-retired-<pid>.sock`), starts nothing new, keeps serving what it holds and exits once nothing is live,
  held or waiting to be released. The app keeps talking to it for those sessions and starts a daemon of its own build for new ones. Nothing is
  killed. A daemon of another major refuses the app and is left alone (its sessions run on). A retired daemon ends its
  connections gracefully, so a process's last exit reaches the app before the daemon leaves (otherwise it read as a
  lost daemon and the session was "brought back").
- **`principia daemon status`**: `host: "daemon"`, the daemon's `pid` and `version`, `sessions`, the app's pid and
  version, `sessionDaemon` (its processes and holds, retired daemons still serving, where new sessions go, whether a
  quit keeps them), `survives` (`appQuit`, `appCrash`, `update`: reattached; `daemonCrash`: resumed), and `host` per
  live session. With no daemon: `host: "in-app"` as before.

QA run (dev build `npx electron-vite build`, then the unsigned `npm run pack:dir` app; each a separate instance:
`HIVE_USER_DATA`, `HOME` and `CLAUDE_CONFIG_DIR` temp folders, a fake `claude` and `codex` first on PATH that stream a
reply as 30 messages a second apart, `--use-mock-keychain`; the founder's data, /Applications/Principia.app and its
daemon untouched; everything started was stopped, daemons included):
1. A shell running `while true; echo loop-$i; sleep 1` and a fake-Claude chat mid-reply; SIGTERM quit: both processes
   still running under the daemon (ppid 1); relaunch: "reattached 2", the shell's scrollback continuous `loop-1 …
   loop-45` with no gap, still counting, Ctrl-C and `echo` answered; the chat showed every tick once and the next turn
   streamed.
2. `kill -9` of the app mid-reply: relaunch reattached both; the chat went on `tick 18 → 22`, no item twice.
3. `kill -9` of the daemon with 4 sessions: interrupted, brought back 22:39:08 (2) and :13 (2); after the fix above
   they run in the fresh daemon.
4. The daemon script rebuilt between quit and relaunch (a new build): "another build holds sessions; handing over", the
   old daemon retired (`daemon-v1-retired-44175.sock`), its shell and chat taken back and answering, new sessions in
   the new daemon; the old one exited once its sessions ended.
5. Setting off: quit stopped every process, the daemon closed ("asked by the app"), the sessions came back at the next
   start as before.
6. From the reattached shell `principia agent-context` answered as `general/<that session>` with the token minted before
   two restarts; the founder token from the same shell: `peer_refused` (exit 5).
7. Packaged (`pack:dir`): the daemon runs from `Contents/Resources/app.asar.unpacked/out/main/session-daemon.js`; a
   shell loop and a chat survived a quit and were reattached with their scrollback, streaming and input.

### 13.4 Business

Work: §12.1 vibiz link + `business show`, §12.2 per-business logins, §12.3 `people` + `person_id`, §12.4 pairing and
the founder token, "Install the principia command".

Acceptance:
1. `vibiz.test.ts`: the allowlist contains only read commands (a test greps for create/delete/send/deploy/pay verbs);
   a fake vibiz CLI's JSON shows up in `business show`; a failing CLI gives `error` and the rest of `business show` still
   returns.
2. With a business login dir present, a spawned session's env has that `CLAUDE_CONFIG_DIR`; without it, none.
3. Every audit, approval, request and token row has `person_id = 'founder'`.
4. From a plain Terminal (outside Principia) against the built app: `principia login` shows a code, the Mac card shows
   the same code, Approve → `principia business list` works with the founder's scope; the same token file used from a
   process inside a Principia session is refused (`peer_refused`); `principia logout` makes it stop working.

#### 13.4.1 Business as built (where reality differs, and why)

Schema 1.3 (the skill is regenerated). New tables `cmd_links` and `people` (one `founder` row, `company_ids` NULL =
every business) are added in `DDL_COMMANDS`; new columns (`cmd_tokens.label`, `cmd_tokens.sliding_ms`,
`phone_devices.push_token|push_env|push_at`) are healed in place, so no schema-version bump.

- **vibiz (§12.1).** `src/main/business/vibiz.ts`. `vibiz status` has no `--json`, so the site part parses its text
  (url, resources, the deployment marked live); payments and inbox use `payments --json` and `email mailboxes --json`.
  Each read runs with cwd `/` (root-owned: vibiz takes the first `vibiz.json` above its cwd before `VIBIZ_PROJECT`,
  and no process of the founder, an agent included, can put one there; a temp folder could be, QA pass 2) with a
  minimal env: PATH, HOME, the
  business's own `VIBIZ_API_KEY` from its keys, `VIBIZ_PROJECT=<slug>`; nothing else of the Mac's env. The key is
  redacted from errors and secret-looking fields come back as `[hidden]`. A business without a key says so and runs
  nothing, and that "no key" answer is not cached. `vibiz.test.ts` checks that no allowlist token is a write verb and that the reader's only `exec` argv is the
  allowlist. `business show` also degrades part by part: agents with Departments off are `[]`, not a failed answer.
- **Logins (§12.2).** `src/main/business/logins.ts`. `business login <claude|codex>` prepares
  `<companies>/<slug>/accounts/<provider>` (0700) and returns the argv (`claude auth login`, `codex login`) and env;
  the CLI runs it in the founder's terminal (`--run false` only prints it). A folder counts as a login only once the
  provider wrote one (`.claude.json` with `oauthAccount` or `.credentials.json`; `auth.json` for Codex), so a half
  done login never breaks spawns. Settings, skills, plugins (Claude) and config/AGENTS/prompts/skills (Codex) are
  symlinked from the system folders so a business keeps the founder's setup; nothing in the system folder is ever
  written. Sessions (not cloud ones), `conversationExists` and engine steps merge the env. Conversations started
  under a business login live in that folder: the chat hub, chat resume/replay and the phone's terminal feed look in
  the session's business folder first, then the system one (only the global Claude history list does not show
  them). No Settings button yet (the UI phase); a Mac sheet login is the CLI's for now.
- **People (§12.3).** `src/main/commands/people.ts`; dispatch checks `(person, business)` after the scope check: an
  unknown person is `forbidden`, a business outside the person's list is `not_found`. `app people list` (H, F).
- **Pairing (§12.4).** `src/main/commands/pairing.ts`. The Mac card is a sheet on a Principia window (a message box
  with no window runs modal on macOS and stalls the whole main process, found in QA); headless, the card gets a small
  window of its own. Besides the card, a paired terminal can approve another with `app cli-devices pending` and
  `app cli-devices approve <id> --code <code>`. The request carries a one-time secret only the asking process holds,
  and `login wait` must come from the same pid; a process inside any Principia session (the reaper's trees, escaped
  ones by tty) is refused before a card shows. When Principia cannot tell who asks (the peercred addon is not built,
  or there is no reaper), every `login` is refused (`peer_refused`): pairing is closed, never open. The card quotes
  the terminal's label as its own words. Every decision (approved, denied, expired) and every refusal is an audit row
  (command `login`, founder/ui from the Mac card or founder/cli from `app cli-devices`, the tok_ id, the label).
  `principia logout` drops the token file only from the founder's own terminal, signing out with that file's token
  and only once the app ended it; inside a session (or with PRINCIPIA_TOKEN) the file is never touched and a refusal
  exits 5. Pending is capped at 3, 10 per 10 minutes, 2 minutes each.
  **Not rotated on use:** several `principia` processes share one token file, so rotation would race and log the
  founder out; instead the token has a 30-day sliding expiry (`sliding_ms`, extended at most once a minute, no 12 h
  idle cap). The token file is 0600 in a 0700 folder, so it is readable by every process of the founder, an agent's
  included (QA pass 2 used it from a fresh pty made with `script`; a Keychain item would not help, since the agent
  can run the same signed launcher). So the token alone never decides what only the founder may decide
  (`src/shared/commands/presence.ts`, dispatch step 9): `approval approve` from a paired terminal is refused
  (`forbidden`, approve on the Mac or the phone), and (since the founder-token decision, §3.3: every write, not only
  the founder-only ones) every write (`keys set`, `task create`, `terminal send`, `app cli-devices approve`,
  `app settings set`, …) and every irreversible command with `--yes` becomes a card of kind `terminal` (or the
  command's own kind) that the founder confirms on the Mac or the phone; the terminal waits up to 2 minutes for the
  tap (`--wait 0` returns at once). The request stays in memory only (a key's value never reaches `cmd_approvals`), so
  a card left over from before a restart does not run. Reads, `logout` and `app cli-devices untrust` run at once (until
  the founder-token decision `approval deny`, `app cli-devices deny|revoke`, `backup create`, `app update check` and
  the sign-in cancel did too; they now wait for the tap like every other write). A launcher written by a dev or QA
  instance pins `HIVE_USER_DATA` together with its socket, so its `principia login` never writes the installed app's
  token file. `app cli install|uninstall [--dir]` replaces the Settings button for now and never replaces a file that
  is not its own link (a link counts as its own only when it points at a Principia launcher, `…/Contents/Resources/
  bin/principia` or `…/run/bin/principia`). `--approval-timeout` takes `90`, `90s`, `1m`, `2h`, `1h30m`; anything
  else is a usage error, never a silent 30 minutes. Text flags stay text in argv (`--code 0370` was the number 370).
- **Approvals to the phone (§5 / §4).** `src/main/push/approvalPush.ts` + `src/cloud/control/push.ts`. The Mac cannot
  hold the APNs key, so it asks the founder's linked cloud (`POST /v1/push`, Mac devices only) to send; the cloud
  validates a strict body (token, environment, title, ask id, collapse id, kind) and sends through APNs HTTP/2 with an
  ES256 JWT (`APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC`). A push never wakes the cloud
  (`CloudLink.call(…, {wake:false})`); no cloud, no push, and the card in Needs you stays the source of truth. The
  title says only the kind ("Approval needed: a delete"), never the business, command or args. Timeout policy: one
  push when the card opens; a reminder at 80 % of its time when it had 10 minutes or more; one outcome push with the
  same collapse id when it is decided or expires ("Expired: nobody answered, nothing was done"), replacing the old
  one. The iPhone app sends its APNs token to the Mac (`POST /api/push`), registers the `PRINCIPIA_APPROVAL` category
  (Approve needs the phone unlocked, Deny) and `PRINCIPIA_REVIEW` (Deny only). Money, customer email and public post
  cards are pushed as kind `review`, so their notification never offers Approve: they are approved on the card in
  Needs you that shows all of it, and the Mac refuses approve-by-id for them (409); a cloud that predates `review`
  gets a plain notification with no actions instead. Other cards are answered from the notification with `POST /api/asks/:askId/answer` (the Mac
  finds the card's business), a tap opens Needs you, and an approval card shows "Expires in N min. If nobody answers,
  nothing is done." The `aps-environment` entitlement is in Release only, so a Debug build on a free team still signs.
  Not verified end to end: no APNs key on the test cloud. PWA Web Push is not built.

### 13.5 Extras

Work: §12.5 artifact share, open-url, browser ops, iOS Simulator commands.

Acceptance:
1. `browser eval "document.title"` in a business browser scope returns the title; `cookies list` shows only that
   business's profile; `pdf` and `download` land in the business's artifacts.
2. `open-url ftp://x` is refused; a 4th agent `open-url` in a minute is rate limited.
3. `artifact share` from an agent waits for approval; without a linked cloud it fails with `cloud_not_linked`.
4. `sim list --json` lists simulators (or a clear error when Xcode is missing); `sim screenshot` writes an artifact.

#### 13.5.1 Extras as built (where reality differs, and why)

- **One copy.** The browser ops are the principia-browser MCP tools as commands (`nouns/extras.ts` → composite
  `browser.op` → the company browser's tool runner); `browser cookies list|set|clear`, `pdf`, `device`, `eval`,
  `upload`, `download` are new ops on the same runner. Every op acts on the caller's own tabs (its chat, task or run);
  the founder picks with `--scope` (default `founder`); General has its own browser, never a business's.
- **Safety as built.** `file:` and Principia's own origins are blocked in the company browser; downloads that can run
  programs (`.sh`, `.dmg`, `.pkg`, `.app`…) are refused for agents (the founder downloads them in the panel);
  `upload` takes only real files under the business's artifacts, folder or projects, no hidden ones and no key-like
  names; cookie values are window-only (agents, General and terminals get names, domains and sizes; `--values`
  is forbidden there); `cookies clear` is ask-first (`delete`). `open-url` opens only http(s), at most 3 a minute per
  agent token, each one in the activity log. `artifact share` checks for a linked cloud before any card
  (`cloud_not_linked`), then is ask-first (`public_post`). The simulator runs through `xcrun simctl` only;
  screenshots and recordings land in the caller's artifacts.
- **QA (this pass).** A built, isolated instance (temp `HIVE_USER_DATA`, `HIVE_DEV_FOUNDER_CLI=1`, fakes first on
  PATH for `claude`, `codex`, `xcrun` and `open`, a QA login shell so the login PATH cannot put the real tools back,
  and the new dev-only `HIVE_DEV_OPEN_URL_LOG` so `open-url` logs links instead of opening the founder's browser;
  never honoured in a packaged app) was driven with Playwright and the real `principia` CLI, from an Acme shell
  session and from the founder's paired terminal (with a tapped trust window) and the window's command door, against a
  local test site. Passed: navigate / snapshot / eval / cookies list (names only; `--values` forbidden for the agent
  and the terminal, shown in the window) / cookies set / cookies clear (a `delete` card; denied: nothing removed;
  approved from the terminal with `--yes`: removed) / download (into artifacts; `tool.sh` refused) / pdf / device +
  reset / screenshot / upload (only the file input, only the business's artifact; the founder token and `/etc/hosts`
  refused) / `file:` navigation refused; open-url ×3 logged, the 4th `rate_limited`, `file:` forbidden; artifact
  shares `[]`, share `cloud_not_linked` before any card; sim list / boot (Simulator shown through the fake `open`) /
  install / launch / open-url / screenshot (artifact) / record start + stop (artifact) / logs / shutdown. Nothing
  failed in the product. One harness lesson: a driver that blocks its event loop (`spawnSync`) stalls Playwright's
  debugger and with it every new tab Electron opens (Page.navigate "did not answer in 15 s"); the driver must call the
  CLI asynchronously.
- **Left as is:** `sim shutdown all` and `sim boot` act on the Mac's simulators, which are not per business (an agent
  of one business can shut down a simulator another uses); `sim install` takes a `.app` path from anywhere (it is
  only handed to simctl).

### 13.6 UI

Work: the Mac UI made simpler, its structure the CLI nouns, every call through the registry.

- Sidebar: **General** (the main chat and Needs you) on top; then each business with **Chats** (chats, terminals,
  Forum, Slack threads), **Tasks** (board, plans), **Agents** (seats and live agents), **Projects** (worktrees,
  terminals, diffs, PRs), **Workflows** (routines, schedules, runs, marketplace), **Memory**, **Keys** (keys and
  connections), **Browser**, **Artifacts**, **Activity**; at the bottom **Spend**, **Cloud**, **Settings**.
- Merged away: Canvas (into Agents' live view), Knowledge (into Memory), Team (into Agents), Portfolio/Passport views
  (into the business's settings), Usage (into Spend), Marketplace (into Workflows), Schedules (into Workflows).
- `src/renderer/src/lib/cmd.ts`: `cmd(path, args)` → preload `window.hive.cmd.run` → IPC `cmd:run` → `dispatch` as
  `founder/ui`. Views call `cmd()`; the per-channel facade is left only for `ui` commands.
- Every action menu has "Copy as command" (the exact `principia …` line), so the UI and the CLI read the same.

Acceptance:
1. A test lists the sidebar items and they equal the noun set above (no extra top-level views).
2. A source test: no file under `src/renderer/src` calls `window.hive.<domain>.<method>` for a channel that is not in
   `UI_ONLY`; everything else goes through `cmd()`.
3. Every action that changes data appears in `activity list` with caller `founder/ui`.
4. In the built app (temp userData), QA walks each sidebar item: it loads, its main action works, "Copy as command"
   pasted into a paired terminal does the same thing.
5. The existing render tests are updated, not deleted, and pass.


#### 13.6.1 UI as built (where reality differs, and why)

What the window is now:

- **Doors by noun.** ⌘1-⌘8 = Chats, Tasks, Projects, Agents, Workflows, Memory, Keys, Cloud (`lib/nav.ts` PRIMARY;
  each door carries its CLI noun). The business is the header (the company switcher), Settings is `app`. More holds
  Files (artifact), Slack, Activity, Spend. `sidebarItems()` is the one list; the app menu, ⌘K and the window title
  read the same words. Toolbars say the noun too (Tasks, Agents, Memory, not Board, Team, Knowledge).
- **Tasks** shows the Board again and **Agents** the team; agent and department pages render (they had fallen back to
  Chats). **Projects** (new, `views/ProjectsView.tsx`) lists repositories with what runs in each and their open
  worktrees (`worktree list`), with New Chat, Terminal and ⋯; it replaces Settings › Repositories (its "move a project
  here from another business" is in Add Project…). **Activity** (new, `views/ActivityView.tsx`) is `activity list`
  with who ran each command (You on the Mac / in a terminal / on the phone, General, an agent, a task, Slack), how it
  ended, Undo (`activity undo`) and paging; the old Canvas is its Runs tab (⇧⌘A opens Activity).
- **Merged away / removed duplicate paths:** Settings › Repositories (now Projects), Add-ons as its own nav item (in
  Workflows; the ⌘K row stays), Canvas as a nav item (Activity › Runs), Team (Agents), Board (Tasks).
- **Kept as the founder uses them:** General's main chat, Chats in the sidebar (its quick doors are the main nouns),
  Search (⇧⌘F), cloud chats, thelastapi Connect (Keys › Tools and Settings › Connections).
- **The command door.** `cmd:run` (src/shared/cmdIpc.ts, src/main/handlers/cmd.ts) runs a command path through
  `dispatch()` as founder/ui. Renderer `lib/cmd.ts`: `cmd()`, `cmdPage()`, a request id on every write (a retried
  click replays the first outcome; checked in the built app), `commandLine()` and `copyCommand()`.
  `formatCommand()` (src/shared/commands/argv.ts) is parseArgv backwards; a test round-trips every registry command.
- **Copy as Command** is on every noun page (lines in `lib/copyLines.ts`, menus in `lib/copyCommands.ts`): the chat
  menu (chat result / send, or `terminal send` for a shell terminal / stop), the project menu (chat start, terminal
  create, worktree create, worktree list), Tasks (toolbar: task list / create; a task's details: task show / update /
  assign / start / comment), Agents (toolbar: agent list; right-click an agent: agent pause or resume / open),
  Workflows (toolbar: workflow list / runs; a workflow's ⋯ menu: workflow show / run), Memory (memory overview /
  facts), Keys (toolbar: keys list / set / connection list; a key's menu: the same for that key; `keys set` never
  carries the value, the CLI reads it from stdin), Cloud (cloud state / machine show / machine wake) and every Activity
  row (the recorded call). `copy-commands.test.ts` parses every line back and runs it from founder/cli and from
  founder/ui through the layer: the same channel gets the same request (a founder-only write from the terminal waits on
  a Mac card, which now has an Ask: below).
- **The board's actions are commands.** Tasks' drops (assign, unpark, approve, move) and the task details' status,
  priority, repository, agent and Start run through `cmd('task …')`, the same lines Copy as Command gives.
- **The founder's terminal gets its cards.** A write (since §3.3's founder-token decision, every write) or an
  irreversible `--yes` from a paired terminal
  (`activity undo`, `app settings set`, `business create`, `keys set`, …) waits for a Mac card. The card's Ask hangs on
  one "Terminal" root made for founder/cli (`askRoot.ts` AskRootCaller), so it is in Needs you, ⌘J, the status bar
  and on the phone, and Approve runs the waiting command.

Where it differs from §13.6, and why:

1. **The per-channel facade stays for the remaining views, and takes the founder's steps of the pipeline.** Every
   `window.hive.<domain>.<method>` call ends in `CommandLayer.ui` as founder/ui (§1 rule 2). For a write it now takes
   the same steps `call()` takes for the founder: the scope decision (the founder's is the business the request
   names, which goes on the audit row), a request id (recorded in Requests, so `request show <id>` answers for a
   window write as for a CLI one, and on the audit row), the audit row with its undo. What it does not do is page:
   `cmd()` pages lists (default 50 rows), while the views expect whole lists. So acceptance 2 is enforced as: every
   facade call in `src/renderer/src` is a registry command or a `UI_ONLY` channel (`shell/nouns.render.test.ts`), the
   noun pages built in this phase (Projects, Activity) and the board's actions use `cmd()`. Moving the remaining views'
   calls to `cmd()` (with `--limit` set where they need whole lists) is left. Tests: `cmd-door.test.ts` (cmd:run
   always runs as founder/ui whatever the request says, `unreachable` without a layer, replayed request ids, the
   audit rule on both doors, the facade's request ids).
2. **The window's reads are not audited on either door** (`safeAudit` skips founder/ui reads), so Activity shows
   changes, not page loads. Company switches (`app settings set activeCompanyId`) are writes and do show.
3. **Sidebar sections inside a door** (Chats › Forum, Slack threads; Agents › live view; Projects › diffs, PRs) are
   not separate rows: the existing pages already hold them (Chats lists conversations, the chat panel shows diffs and
   PRs). The sidebar's PROJECTS quick list (sessions by repository) stays as a shortcut; its heading opens Projects.
4. **Business settings** stay in Settings › This company (General, Connections, Danger zone) rather than a Business
   page of their own.
5. **Acceptance 4 (QA walks each item in the built app)** was done by the builder with screenshots taken through the
   renderer's DevTools protocol (`Page.captureScreenshot`), because `screencapture` is not allowed to record the
   screen here. In a temp-userData instance: a business created and projects and a task added through `cmd:run`;
   a retried request id replayed; every door, More › Activity (and Runs), Settings, General's chat and Search opened;
   Activity listed the window's writes as founder/ui; `task show`, `worktree list` and `activity list` run from the
   paired terminal did the same reads. A `business create` from the paired terminal waits for a Mac card, by design
   (§12.4); that card is in Needs you and can be approved (it had no Ask before this fix).

### 13.7 Not yet

Honest list of what this branch does not do (larger items, not part of the final fix run):

- **The session daemon** (§13.3.2), what is left:
  - A real auto-update (Squirrel.Mac installing a signed release under a running daemon) was not run: an unsigned
    build cannot update. Checked instead: the daemon ships unpacked, loads everything at start, is not the app's child
    (ShipIt waits only for the app), and a new build hands over (QA 4).
  - Cloud chats and Codex app-server chats stay in-app (a quit stops them; the wake queue resumes them).
  - The real Claude CLI was not used in QA (a fake that streams); a permission request open across a reattach is
    covered by tests only. A turn that printed more than the 2 MB ring since the app left loses the start of its
    unfinished part (finished messages come from the transcript).
  - The menu's Quit was not clicked (QA quit with SIGTERM, the same path minus the dialog); the idle exit after 10
    minutes and `principia serve` / the LaunchAgent with a daemon were not run live (tests only).
  - A daemon that lives but does not answer (or refuses the app) keeps its sessions pending: their rows read as
    running with nothing attached until it answers. A daemon that refuses the app for good (a peer-check false
    positive) leaves them so until it exits; `principia daemon status` shows its `lastError`. The pending path was
    checked with tests (a slow hello, a refusal, a pending daemon that dies, the 10 s cap with a stand-in daemon
    process), not yet on a live instance.
- **PWA Web Push** (§13.3): approval pushes go to the iPhone app only; the phone web app gets no push.
- **Every view on `cmd()`** (§13.6.1 point 1): the remaining views still call the per-channel facade (which ends in
  the same layer as founder/ui), unpaged.
- **Sidebar sub-sections** (§13.6.1 point 3): Chats › Forum / Slack threads, Agents › live view, Projects › diffs / PRs
  are not separate sidebar rows.

---

## 14. Rules that do not change

- Secret values never leave the window: no command returns them; `keys set` reads stdin; `secrets:reveal/copy` are UI.
- The author broker's approval of routines, the Forum's rules, the Phone's `PHONE_CHANNELS` and the company guards
  (`src/main/handlers/companyScope.ts`) stay in force underneath; the command layer adds checks, it never removes one.
- General routes work to businesses and never reads their keys, memory or connections.
- The brain stays on the Mac by default; the VM can run `principia serve` only behind `cloud.serveOnVm` (off).

/**
 * Every entity principiad stores and every client shows. Field names are the wire names (camelCase); the server's
 * SQLite columns may differ but what crosses a boundary is exactly this.
 */
import { z } from 'zod'
import {
  AgentId,
  ApprovalId,
  AuditEventId,
  BackupId,
  ContactId,
  DeviceId,
  IdempotencyKey,
  InboxItemId,
  InviteId,
  LaterId,
  PeerMessageId,
  ProjectId,
  PublicKey32,
  RoutineId,
  RunId,
  ShareId,
  Timestamp,
  WorktreeId,
} from './ids.ts'

// ---------------------------------------------------------------------------------------------------------------
// Projects and worktrees
// ---------------------------------------------------------------------------------------------------------------

export const Project = z.object({
  id: ProjectId,
  name: z.string().min(1).max(80),
  /** lowercase, used in paths and branch names */
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  /** the main checkout on the server */
  repoPath: z.string().min(1),
  repoUrl: z.string().nullable(),
  defaultBranch: z.string().min(1),
  /** names of the env vars kept for this project (values never leave the server; injected only at spawn) */
  envKeys: z.array(z.string()),
  /** the project's NOTES.md (replaces v1's memory system) */
  notesPath: z.string(),
  createdAt: Timestamp,
  archivedAt: Timestamp.nullable(),
})
export type Project = z.infer<typeof Project>

export const Worktree = z.object({
  id: WorktreeId,
  projectId: ProjectId,
  path: z.string().min(1),
  branch: z.string().min(1),
  baseRef: z.string().min(1),
  /** the port reserved for this worktree (PORT in the agent's env) */
  port: z.number().int().min(1024).max(65535),
  createdAt: Timestamp,
  removedAt: Timestamp.nullable(),
})
export type Worktree = z.infer<typeof Worktree>

// ---------------------------------------------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------------------------------------------

/**
 * Agent state comes only from Claude Code hooks and Codex notify (see hooks.ts), never from screen scraping.
 *  idle              waiting for the next message (Stop hook, a turn ended)
 *  busy              working on a turn
 *  needs_input       asked the user something (Notification idle_prompt / elicitation)
 *  needs_permission  blocked on a tool permission (PermissionRequest)
 *  compacting        compacting its context (PreCompact until the next event)
 *  done              reported done (agent.report) or ended cleanly
 *  failed            ended with an error, hit a limit, or reported failed
 *  interrupted       its process went away without ending (crash, reboot); agent.resume brings it back
 */
export const AGENT_STATES = ['idle', 'busy', 'needs_input', 'needs_permission', 'compacting', 'done', 'failed', 'interrupted'] as const
export const AgentState = z.enum(AGENT_STATES)
export type AgentState = z.infer<typeof AgentState>

/** States in which the agent's process is not running and will not run again without agent.resume. */
export const TERMINAL_AGENT_STATES: readonly AgentState[] = ['done', 'failed', 'interrupted']
/** States that put an item in the owner's inbox. */
export const ATTENTION_AGENT_STATES: readonly AgentState[] = ['needs_input', 'needs_permission', 'failed']

export const AgentCli = z.enum(['claude', 'codex'])
export type AgentCli = z.infer<typeof AgentCli>

/**
 * Claude Code's --permission-mode for an agent. null: Claude Code's own default, where each tool permission goes to
 * the owner as an approval (PermissionRequest hook). Codex ignores it.
 */
export const PermissionMode = z.enum(['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan'])
export type PermissionMode = z.infer<typeof PermissionMode>

export const AgentLimits = z.object({
  /** the agent is stopped (failed, reason wall_time) after this many minutes of work (busy or compacting; idle time does not count) */
  wallTimeMin: z.number().int().min(1).max(7 * 24 * 60).default(240),
  /** busy with no hook event for this long counts as stuck: an inbox item, then a stop at twice the time */
  stuckAfterMin: z.number().int().min(1).max(24 * 60).default(20),
  /** daily spend ceiling in USD measured from hook/transcript usage; null = the server default */
  dailyBudgetUsd: z.number().min(0).nullable().default(null),
  /** systemd-run --scope -p MemoryMax for this agent's process tree. The default stands for chatMemoryMb: it grows with the VM */
  memoryMaxMb: z.number().int().min(256).max(65536).default(12288),
})
export const DEFAULT_MEMORY_MB = 12288
/** What one agent may use when nobody set a limit: three quarters of the machine, the rest is for the system and Principia. */
export const chatMemoryMb = (totalBytes: number): number => Math.min(65536, Math.max(4096, Math.floor((totalBytes / 1024 ** 3) * 0.75) * 1024))
export type AgentLimits = z.infer<typeof AgentLimits>

/** Who started an agent. */
export const Origin = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('owner'), deviceId: DeviceId.nullable() }),
  z.object({ kind: z.literal('agent'), agentId: AgentId }),
  z.object({ kind: z.literal('routine'), routineId: RoutineId, runId: RunId }),
  z.object({ kind: z.literal('peer'), contactId: ContactId, peerMessageId: PeerMessageId }),
])
export type Origin = z.infer<typeof Origin>

/** Why a state was entered, when the state alone does not say (failed: limit name; needs_input: the question). */
export const StateReason = z.enum([
  'turn_ended',
  'question',
  'permission',
  'reported',
  'exit_ok',
  'exit_error',
  'wall_time',
  'stuck',
  'budget',
  'memory_cap',
  'login_expired',
  'usage_limit',
  'stopped',
  'crash',
  'reboot',
])
export type StateReason = z.infer<typeof StateReason>

/** A chat's picture: a small square JPEG or PNG as a data URI (the phone sends ~256px, well under the cap). */
export const Avatar = z
  .string()
  .max(200_000)
  .regex(/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/, 'expected a data:image/jpeg or data:image/png base64 URI')
export type Avatar = z.infer<typeof Avatar>

export const Agent = z.object({
  id: AgentId,
  projectId: ProjectId,
  /** null: runs in the project's main checkout (read-only work) */
  worktreeId: WorktreeId.nullable(),
  /** the agent that launched this one (workers), null for top-level agents */
  parentId: AgentId.nullable(),
  name: z.string().min(1).max(80),
  cli: AgentCli,
  model: z.string().nullable(),
  /** Claude Code --permission-mode it runs with; null: Claude Code's default (permissions go to the owner) */
  permissionMode: PermissionMode.nullable(),
  state: AgentState,
  stateReason: StateReason.nullable(),
  /** short human text for the current state (the question asked, the tool waiting for permission) */
  stateDetail: z.string().max(2000).nullable(),
  /** the CLI's own conversation id (claude --resume <id>, codex resume <id>) */
  sessionId: z.string().nullable(),
  /** the session daemon's process id while a process exists */
  procId: z.string().nullable(),
  origin: Origin,
  /** a sandboxed agent (peer requests): sees only its shared worktree, no env, no secrets */
  sandboxed: z.boolean(),
  limits: AgentLimits,
  /** the agent's last agent.report summary */
  report: z.string().max(20000).nullable(),
  costUsdToday: z.number().min(0),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  lastEventAt: Timestamp.nullable(),
  /** the chat's picture (a routine's runs inherit the routine's) */
  avatar: Avatar.nullable(),
  endedAt: Timestamp.nullable(),
  /** pinned to the top of the chat list (agent.pin); null: not pinned */
  pinnedAt: Timestamp.nullable(),
  /** the owner marked it done (agent.clear): off the chat lists until something new happens in it */
  clearedAt: Timestamp.nullable().default(null),
  /** the CLI's own subagents at work right now (agent.subagents lists them) */
  subagentsRunning: z.number().int().min(0).default(0),
})
export type Agent = z.infer<typeof Agent>

/**
 * A message to an agent at a later time (agent.later). At `at` principiad delivers it exactly like agent.send (typed
 * in, queued while busy, or the agent resumed if it ended); if it cannot, the owner gets an inbox item saying why.
 *  pending   waits for its time
 *  sending   being delivered right now (a restart in this state marks it failed: it may or may not have gone in)
 *  sent      delivered (delivery says how)
 *  failed    could not be delivered (error says why)
 *  canceled  canceled by the owner before its time
 */
export const LaterStatus = z.enum(['pending', 'sending', 'sent', 'failed', 'canceled'])
export type LaterStatus = z.infer<typeof LaterStatus>

export const Later = z.object({
  id: LaterId,
  agentId: AgentId,
  text: z.string().min(1).max(200_000),
  at: Timestamp,
  status: LaterStatus,
  delivery: z.enum(['delivered', 'queued', 'resumed']).nullable(),
  error: z.string().nullable(),
  createdAt: Timestamp,
  /** when it was sent, failed or canceled */
  doneAt: Timestamp.nullable(),
})
export type Later = z.infer<typeof Later>

/**
 * What agents produced, derived from what principiad already keeps (library.list), newest first:
 *  report  a finished agent's report
 *  link    a URL found in its report or its last messages (pull requests, issues, pages), with a title guess
 */
const LibraryBase = {
  agentId: AgentId,
  agentName: z.string(),
  projectId: ProjectId,
  /** the agent's state when it ended (done or failed) */
  state: AgentState,
  /** when the agent ended */
  at: Timestamp,
}
export const LibraryItem = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('report'),
    ...LibraryBase,
    text: z.string(),
    /** the branch of its worktree, when it had one */
    branch: z.string().nullable(),
  }),
  z.object({ kind: z.literal('link'), ...LibraryBase, url: z.string(), title: z.string() }),
])
export type LibraryItem = z.infer<typeof LibraryItem>

/**
 * A subagent the CLI itself started inside an agent (Claude Code's Agent tool, Codex's spawned threads), read from the
 * files the CLI keeps. Not an agent of the server: it cannot be messaged or stopped on its own.
 */
export const Subagent = z.object({
  id: z.string().min(1).max(200),
  /** what it was asked to do, in a few words */
  name: z.string().max(300),
  /** its type ("general-purpose", "Explore"); null when the CLI does not say */
  kind: z.string().max(100).nullable(),
  model: z.string().nullable(),
  /** stopped: it ended with its agent, without finishing */
  status: z.enum(['running', 'done', 'stopped']),
  startedAt: Timestamp,
  lastActivityAt: Timestamp,
  endedAt: Timestamp.nullable(),
  /** every token it used: input, cache reads and writes, output */
  tokens: z.number().int().min(0),
  /** the output part of `tokens` */
  outputTokens: z.number().int().min(0),
  toolUses: z.number().int().min(0),
  /** its latest step in a few words ("Bash pnpm test"); null when unknown */
  now: z.string().max(300).nullable(),
  /** 1: started by the agent; 2 and more: by another subagent */
  depth: z.number().int().min(1),
})
export type Subagent = z.infer<typeof Subagent>

/** One entry of an agent's transcript as clients show it (parsed from the CLI's transcript file, never the screen). */
export const TranscriptItem = z.object({
  seq: z.number().int().min(0),
  at: Timestamp,
  role: z.enum(['user', 'assistant', 'tool_use', 'tool_result', 'system']),
  text: z.string(),
  toolName: z.string().nullable(),
})
export type TranscriptItem = z.infer<typeof TranscriptItem>

// ---------------------------------------------------------------------------------------------------------------
// Sessions: the Claude Code and Codex sessions on the server's disk, and the ones other machines send it
// ---------------------------------------------------------------------------------------------------------------

/**
 * One CLI session, found by session.search. `key` names it everywhere: "<machine>:<cli>:<sessionId>".
 *  machine    'server' for a session on this server's disk; else the name of the device that sent it (session.import),
 *             e.g. the owner's Mac. Only a server session can be resumed exactly; another machine's is continued from
 *             its text (session.continue hands it to a new agent).
 *  repo       the git remote of its cwd, normalized ("github.com/owner/repo"), when known
 *  projectId  the project it belongs to: by cwd (server) or by repo, when one matches
 *  agentId    the Principia agent that ran it, when one did (open that agent instead of continuing)
 *  snippet    for a query: the matching text with the hits in [[...]]; for no query: the last user message
 */
export const SessionHit = z.object({
  key: z.string().min(1),
  machine: z.string().min(1),
  cli: AgentCli,
  sessionId: z.string().min(1),
  title: z.string(),
  cwd: z.string().nullable(),
  repo: z.string().nullable(),
  projectId: ProjectId.nullable(),
  agentId: AgentId.nullable(),
  startedAt: Timestamp.nullable(),
  updatedAt: Timestamp,
  /** user + assistant text messages */
  turns: z.number().int().min(0),
  snippet: z.string(),
  resumable: z.boolean(),
})
export type SessionHit = z.infer<typeof SessionHit>

/** A session's conversation as clients show it: user and assistant text only (tools left out), oldest first. */
export const SessionMessage = z.object({ role: z.enum(['user', 'assistant']), text: z.string(), at: Timestamp.nullable() })
export type SessionMessage = z.infer<typeof SessionMessage>

/** What another machine sends for one of its sessions (session.import): its metadata and text, no tool output. */
export const SessionDigest = z.object({
  cli: AgentCli,
  sessionId: z.string().min(1).max(200),
  title: z.string().max(500),
  cwd: z.string().max(4096).nullable(),
  repo: z.string().max(500).nullable(),
  startedAt: Timestamp.nullable(),
  updatedAt: Timestamp,
  /** user and assistant text messages, oldest first; the sender keeps the total under SESSION_DIGEST_MAX_CHARS */
  messages: z.array(SessionMessage).max(5000),
})
export type SessionDigest = z.infer<typeof SessionDigest>
/** the most text one digest carries (the sender keeps the newest messages and drops the oldest past it) */
export const SESSION_DIGEST_MAX_CHARS = 200_000

// ---------------------------------------------------------------------------------------------------------------
// Runs and routines
// ---------------------------------------------------------------------------------------------------------------

export const RunStatus = z.enum(['queued', 'running', 'succeeded', 'failed', 'canceled', 'skipped', 'interrupted'])
export type RunStatus = z.infer<typeof RunStatus>

/** One execution: an agent's life from launch to end, whether a person, an agent, a routine or a peer started it. */
export const Run = z.object({
  id: RunId,
  agentId: AgentId.nullable(),
  routineId: RoutineId.nullable(),
  trigger: z.enum(['manual', 'agent', 'routine', 'peer', 'resume']),
  status: RunStatus,
  /** routines: the cron slot this run belongs to (the dedupe key: one run per routine per slot) */
  slot: Timestamp.nullable(),
  queuedAt: Timestamp,
  startedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
  /** skipped: overlap / missed; failed: the agent's stateReason */
  reason: z.string().nullable(),
  costUsd: z.number().min(0),
})
export type Run = z.infer<typeof Run>

/** A 5-field cron expression (minute hour day-of-month month day-of-week); names (JAN, MON) and steps allowed. */
export const CronExpr = z
  .string()
  .trim()
  .refine((s) => s.split(/\s+/).length === 5, 'expected 5 cron fields: minute hour day-of-month month day-of-week')
  .refine((s) => /^[0-9A-Za-z*,/\-?\s]+$/.test(s), 'unexpected character in cron expression')

/** An IANA time zone this runtime knows (Europe/Madrid, America/Argentina/Buenos_Aires, UTC). */
export const TimeZone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}, 'unknown IANA time zone')

/**
 * What fires a routine. Only cron exists now; email/payment/reply triggers are planned and will be added as new
 * variants of this union (a minor protocol bump).
 *
 * Cron semantics, in the routine's own zone: a local time that does not exist (spring-forward gap) fires at the next
 * valid minute; a local time that happens twice (fall-back) fires once, at its first occurrence.
 */
export const RoutineTrigger = z.discriminatedUnion('kind', [z.object({ kind: z.literal('cron'), cron: CronExpr, tz: TimeZone })])
export type RoutineTrigger = z.infer<typeof RoutineTrigger>

/** run_once: after downtime, slots missed collapse into one run on start. skip: missed slots are recorded as skipped. */
export const MissedPolicy = z.enum(['run_once', 'skip'])
export type MissedPolicy = z.infer<typeof MissedPolicy>
/** skip: a slot that comes while the previous run is still going is skipped. queue: it waits for it (at most one waits). */
export const OverlapPolicy = z.enum(['skip', 'queue'])
export type OverlapPolicy = z.infer<typeof OverlapPolicy>

export const Routine = z.object({
  id: RoutineId,
  projectId: ProjectId,
  name: z.string().min(1).max(120),
  /** what the routine's agent is told */
  prompt: z.string().min(1).max(100_000),
  cli: AgentCli,
  model: z.string().nullable(),
  trigger: RoutineTrigger,
  missedPolicy: MissedPolicy,
  overlapPolicy: OverlapPolicy,
  /** each run gets a fresh worktree (true) or runs in the main checkout (false) */
  worktree: z.boolean(),
  limits: AgentLimits,
  enabled: z.boolean(),
  /** set when imported from v1: the v1 schedule id (it was disabled in v1 in the same operation) */
  importedFrom: z.object({ v1ScheduleId: z.string(), importedAt: Timestamp }).nullable(),
  nextRunAt: Timestamp.nullable(),
  lastRunAt: Timestamp.nullable(),
  /** the picture its runs' chats show */
  avatar: Avatar.nullable(),
  /** Claude Code --permission-mode its runs use; null or absent: the server default */
  permissionMode: PermissionMode.nullable().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type Routine = z.infer<typeof Routine>

// ---------------------------------------------------------------------------------------------------------------
// Approvals and inbox
// ---------------------------------------------------------------------------------------------------------------

/**
 * permission     a CLI asked to use a tool (PermissionRequest hook)
 * command        an agent called a command whose spec needs approval
 * peer_request   a coworker's agent asked one of yours (untrusted text, shown in full)
 * risky_action   money, deletes, sends: needs presence (Face ID on the phone) whoever asks
 */
export const ApprovalKind = z.enum(['permission', 'command', 'peer_request', 'risky_action'])
export type ApprovalKind = z.infer<typeof ApprovalKind>

export const ApprovalStatus = z.enum(['pending', 'approved', 'denied', 'expired', 'canceled'])
export type ApprovalStatus = z.infer<typeof ApprovalStatus>

export const Approval = z.object({
  id: ApprovalId,
  kind: ApprovalKind,
  /** true: deciding needs a presence proof (Face ID) */
  risky: z.boolean(),
  status: ApprovalStatus,
  agentId: AgentId.nullable(),
  contactId: ContactId.nullable(),
  /** kind command / risky_action: the command and its (redacted) args */
  cmd: z.string().nullable(),
  args: z.unknown().nullable(),
  /** one line for the card */
  title: z.string().max(200),
  /** the full text the owner decides on (for peer requests: the whole untrusted request, never cut) */
  detail: z.string(),
  idempotencyKey: IdempotencyKey.nullable(),
  requestedAt: Timestamp,
  expiresAt: Timestamp,
  decidedAt: Timestamp.nullable(),
  decidedBy: DeviceId.nullable(),
  note: z.string().max(2000).nullable(),
})
export type Approval = z.infer<typeof Approval>

/** The inbox is the source of truth; push only nudges the phone to look at it. */
export const InboxKind = z.enum([
  'approval',
  'needs_input',
  'done',
  'failed',
  'stuck',
  'login_expired',
  'usage_limit',
  'peer_request',
  'peer_reply',
  'routine_missed',
  'backup_failed',
  'info',
])
export type InboxKind = z.infer<typeof InboxKind>

export const InboxItem = z.object({
  id: InboxItemId,
  kind: InboxKind,
  title: z.string().max(200),
  body: z.string(),
  agentId: AgentId.nullable(),
  approvalId: ApprovalId.nullable(),
  contactId: ContactId.nullable(),
  routineId: RoutineId.nullable(),
  createdAt: Timestamp,
  readAt: Timestamp.nullable(),
  resolvedAt: Timestamp.nullable(),
})
export type InboxItem = z.infer<typeof InboxItem>

/** The run queue. Paused by login-expired / usage-limit (resumes on its own at resumeAt) or by hand. */
export const QueueState = z.object({
  paused: z.boolean(),
  reason: z.enum(['manual', 'login_expired', 'usage_limit']).nullable(),
  resumeAt: Timestamp.nullable(),
  running: z.number().int().min(0),
  queued: z.number().int().min(0),
  /** global concurrency cap */
  cap: z.number().int().min(1),
})
export type QueueState = z.infer<typeof QueueState>

// ---------------------------------------------------------------------------------------------------------------
// Devices and pairing
// ---------------------------------------------------------------------------------------------------------------

export const DevicePlatform = z.enum(['ios', 'android', 'web', 'cli'])
export type DevicePlatform = z.infer<typeof DevicePlatform>

export const Device = z.object({
  id: DeviceId,
  name: z.string().min(1).max(80),
  platform: DevicePlatform,
  /** the device's Ed25519 key: signs presence proofs (Face ID gated on phones) */
  signPublicKey: PublicKey32,
  /** the device's X25519 key: the relay tunnel's static key */
  boxPublicKey: PublicKey32,
  pushRegistered: z.boolean(),
  pairedAt: Timestamp,
  lastSeenAt: Timestamp.nullable(),
  revokedAt: Timestamp.nullable(),
})
export type Device = z.infer<typeof Device>

/**
 * What the pairing QR encodes (as `principia://pair?d=<base64url JSON>`). Expires in 5 minutes, one use.
 * The phone verifies nothing it cannot: it trusts serverSignPublicKey because it scanned it.
 */
export const PairingQr = z.object({
  v: z.literal(1),
  serverId: z.string().min(1),
  serverName: z.string(),
  serverSignPublicKey: PublicKey32,
  serverBoxPublicKey: PublicKey32,
  relayUrl: z.string().nullable(),
  /** the direct address over Tailscale (fallback when the relay is down) */
  tailnetUrl: z.string().nullable(),
  pairingId: z.string().min(1),
  /** the device id this pairing will create, reserved at start: lets the phone pair through the relay */
  deviceId: DeviceId.optional(),
  /** one-time secret (base64url, 32 bytes) */
  secret: z.string().min(16),
  expiresAt: Timestamp,
})
export type PairingQr = z.infer<typeof PairingQr>

/** A device's proof that its holder is present (Face ID unlocked the signing key) for one approval. */
export const PresenceProof = z.object({
  deviceId: DeviceId,
  /** signs `principia-presence-v1\n<approvalId>\n<decision>\n<at>` */
  at: Timestamp,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
})
export type PresenceProof = z.infer<typeof PresenceProof>

// ---------------------------------------------------------------------------------------------------------------
// People: identity, contacts, invites, peer messages, shares
// ---------------------------------------------------------------------------------------------------------------

/** This server's identity. serverId = base64url(sha256(signPublicKey))[0..22]. */
export const ServerIdentity = z.object({
  serverId: z.string().min(1),
  name: z.string(),
  signPublicKey: PublicKey32,
  boxPublicKey: PublicKey32,
  relayUrl: z.string().nullable(),
})
export type ServerIdentity = z.infer<typeof ServerIdentity>

/** Which of your agents a contact may message, and whether each request waits for you (the default). */
export const ContactPolicy = z.object({
  /** agent names (stable across agent restarts) the contact may address; empty = none */
  agents: z.array(z.string()),
  /** always true: peer text never runs without the owner's approval (false is refused with `forbidden`) */
  requireApproval: z.literal(true).default(true),
  maxRequestsPerHour: z.number().int().min(0).max(1000).default(10),
  /** may this contact Watch / Work on chats you share */
  allowShares: z.boolean().default(true),
  /**
   * repo paths (gitignore-style patterns, e.g. "/docs/") the contact's sandboxed requests may see in their shared
   * worktree; empty = none: the worktree holds no file of the repo until the owner lists some
   */
  sharedPaths: z.array(z.string().min(1).max(200)).max(100).default([]),
})
export type ContactPolicy = z.infer<typeof ContactPolicy>

export const Contact = z.object({
  id: ContactId,
  name: z.string().min(1).max(80),
  identity: ServerIdentity,
  policy: ContactPolicy,
  addedAt: Timestamp,
  lastMessageAt: Timestamp.nullable(),
  revokedAt: Timestamp.nullable(),
})
export type Contact = z.infer<typeof Contact>

/** link: valid 24h, a URL with a 32-byte token. code: valid 1h, 8 characters to read out. Both one use. */
export const Invite = z.object({
  id: InviteId,
  kind: z.enum(['link', 'code']),
  /** link: the URL; code: e.g. "K7QF-9MZD" */
  value: z.string(),
  expiresAt: Timestamp,
  usedAt: Timestamp.nullable(),
  usedBy: ContactId.nullable(),
})
export type Invite = z.infer<typeof Invite>

/** The decrypted content of a peer envelope (relay.ts PeerEnvelope carries it encrypted and signed). */
export const PeerPayload = z.discriminatedUnion('kind', [
  /** ask one of the recipient's agents (by name). Untrusted text on the receiving side. */
  z.object({ kind: z.literal('request'), requestId: z.string(), toAgent: z.string(), text: z.string().max(100_000) }),
  /** the answer to a request (after approval and a sandboxed run), or its refusal */
  z.object({
    kind: z.literal('reply'),
    requestId: z.string(),
    status: z.enum(['done', 'denied', 'failed', 'expired']),
    text: z.string().max(100_000),
  }),
  /** an invite being redeemed: the redeemer's identity plus the invite secret */
  z.object({ kind: z.literal('invite_accept'), inviteSecret: z.string(), identity: ServerIdentity, name: z.string() }),
  /** a chat shared with the recipient (Watch or Work here) */
  z.object({ kind: z.literal('share'), shareId: z.string(), mode: z.enum(['watch', 'work']), agentName: z.string(), url: z.string() }),
  /** the sender no longer accepts anything from the recipient */
  z.object({ kind: z.literal('revoke') }),
])
export type PeerPayload = z.infer<typeof PeerPayload>

export const PeerMessage = z.object({
  id: PeerMessageId,
  contactId: ContactId,
  direction: z.enum(['in', 'out']),
  payload: PeerPayload,
  /** in: pending until approved/denied; out: sent until the relay accepts, then delivered on ack */
  status: z.enum(['pending', 'approved', 'denied', 'running', 'answered', 'sent', 'delivered', 'failed']),
  approvalId: ApprovalId.nullable(),
  /**
   * in (a request): the sandboxed agent that runs it once approved. out (a request we sent): the agent that called
   * peer.send (null for the owner), so the reply's inbox item points at it.
   */
  agentId: AgentId.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type PeerMessage = z.infer<typeof PeerMessage>

/** watch: read-only live view; work: may also send messages to the agent. */
export const Share = z.object({
  id: ShareId,
  agentId: AgentId,
  mode: z.enum(['watch', 'work']),
  /** a contact, or null for a web guest link */
  contactId: ContactId.nullable(),
  /** the guest link (guests only; the token is shown once, at creation) */
  url: z.string().nullable(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  revokedAt: Timestamp.nullable(),
})
export type Share = z.infer<typeof Share>

// ---------------------------------------------------------------------------------------------------------------
// Audit and backups
// ---------------------------------------------------------------------------------------------------------------

export const Actor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('owner'), deviceId: DeviceId.nullable() }),
  z.object({ kind: z.literal('agent'), agentId: AgentId }),
  z.object({ kind: z.literal('peer'), contactId: ContactId }),
  z.object({ kind: z.literal('guest'), shareId: ShareId }),
  z.object({ kind: z.literal('routine'), routineId: RoutineId }),
  z.object({ kind: z.literal('system') }),
])
export type Actor = z.infer<typeof Actor>

export const AuditEvent = z.object({
  id: AuditEventId,
  at: Timestamp,
  actor: Actor,
  cmd: z.string(),
  /** args after redaction (secrets and env values never reach the audit log) */
  args: z.unknown(),
  outcome: z.enum(['ok', 'error', 'refused', 'pending_approval', 'replayed']),
  errorCode: z.string().nullable(),
  idempotencyKey: IdempotencyKey.nullable(),
  approvalId: ApprovalId.nullable(),
})
export type AuditEvent = z.infer<typeof AuditEvent>

export const Backup = z.object({
  id: BackupId,
  at: Timestamp,
  /** where the encrypted archive is (local path or bucket URL) */
  location: z.string(),
  sizeBytes: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  kind: z.enum(['daily', 'manual']),
  /** last restore drill that opened this backup and checked it */
  verifiedAt: Timestamp.nullable(),
})
export type Backup = z.infer<typeof Backup>

/** The pinned agent CLIs (Claude Code is pinned; an upgrade can be rolled back). */
export const RuntimeInfo = z.object({
  cli: AgentCli,
  pinned: z.string().nullable(),
  installed: z.string().nullable(),
  previous: z.string().nullable(),
  loggedIn: z.boolean(),
})
export type RuntimeInfo = z.infer<typeof RuntimeInfo>

export const ServerStatus = z.object({
  protocol: z.string(),
  version: z.string(),
  serverId: z.string(),
  startedAt: Timestamp,
  daemon: z.object({ ok: z.boolean(), pid: z.number().int().nullable(), version: z.string().nullable() }),
  queue: QueueState,
  agents: z.record(AgentState, z.number().int().min(0)),
  runtimes: z.array(RuntimeInfo),
  lastBackupAt: Timestamp.nullable(),
  inboxUnresolved: z.number().int().min(0),
})
export type ServerStatus = z.infer<typeof ServerStatus>

const Used = z.object({ total: z.number().min(0), used: z.number().min(0).nullable() })
/** The machine principiad runs on: its size and how full it is now (bytes). `used` null: not known on this system. */
export const MachineInfo = z.object({
  hostname: z.string(),
  os: z.string(),
  arch: z.string(),
  cpu: z.object({ model: z.string(), cores: z.number().int().min(1), usedPct: z.number().min(0).max(100) }),
  memory: Used,
  swap: Used.nullable(),
  /** the disk Principia's data is on */
  disk: Used,
  bootedAt: Timestamp,
  /** null: not a cloud VM we recognise */
  cloud: z.object({ provider: z.literal('Google Cloud'), machineType: z.string(), zone: z.string() }).nullable(),
})
export type MachineInfo = z.infer<typeof MachineInfo>

/** The sizes a VM can be given from the app, smallest first. */
export const VM_SIZES = [
  { type: 'e2-standard-2', cores: 2, memoryGb: 8 },
  { type: 'e2-standard-4', cores: 4, memoryGb: 16 },
  { type: 'e2-standard-8', cores: 8, memoryGb: 32 },
  { type: 'e2-highmem-8', cores: 8, memoryGb: 64 },
  { type: 'e2-standard-16', cores: 16, memoryGb: 64 },
  { type: 'e2-highmem-16', cores: 16, memoryGb: 128 },
  { type: 'e2-standard-32', cores: 32, memoryGb: 128 },
] as const
export const VmStatus = z.object({
  type: z.string(),
  /** the size it is changing to now */
  changingTo: z.string().nullable(),
  /** why the last change did not work */
  error: z.string().nullable(),
})
export type VmStatus = z.infer<typeof VmStatus>
export const VmResize = z.object({ type: z.enum(VM_SIZES.map((s) => s.type)) })

/** v1 migration: what the importer found in hive.db (read-only) and what it proposes. */
export const ImportPlanItem = z.object({
  kind: z.enum(['schedule', 'workflow', 'agent', 'repo', 'secret', 'company', 'profile']),
  v1Id: z.string(),
  name: z.string(),
  /** what v2 does with it: a routine, a project, an env key, or nothing (cut on purpose) */
  action: z.enum(['routine', 'project', 'env_key', 'notes', 'skip']),
  /** schedules: enabled in v1 now */
  enabledInV1: z.boolean().nullable(),
  /** schedules: the v2 routine this would become (preview) */
  routine: z
    .object({ name: z.string(), trigger: RoutineTrigger, prompt: z.string(), projectSlug: z.string().nullable() })
    .nullable(),
  warnings: z.array(z.string()),
  /** clean: moves as is; needs_human: a decision is open (see warnings); skip: cut on purpose */
  status: z.enum(['clean', 'needs_human', 'skip']).default('clean'),
})
export type ImportPlanItem = z.infer<typeof ImportPlanItem>

export const ImportPlan = z.object({
  source: z.string(),
  readAt: Timestamp,
  counts: z.object({
    schedules: z.number().int(),
    enabledSchedules: z.number().int(),
    workflows: z.number().int(),
    agents: z.number().int(),
    repos: z.number().int(),
    secrets: z.number().int(),
  }),
  items: z.array(ImportPlanItem),
})
export type ImportPlan = z.infer<typeof ImportPlan>

// ---------------------------------------------------------------------------------------------------------------
// Accounts: the CLIs' logins on the server
// ---------------------------------------------------------------------------------------------------------------

/** The logins agents use on the server: Claude Code, Codex, GitHub (gh + git over HTTPS) and vibiz. */
export const AccountTool = z.enum(['claude', 'codex', 'gh', 'vibiz'])
export type AccountTool = z.infer<typeof AccountTool>

export const AccountInfo = z.object({
  tool: AccountTool,
  installed: z.boolean(),
  loggedIn: z.boolean(),
  /** the account as the CLI names it (an email, a GitHub login) */
  who: z.string().nullable(),
  expiresAt: Timestamp.nullable(),
  /** a short note when the check itself failed */
  detail: z.string().nullable(),
})
export type AccountInfo = z.infer<typeof AccountInfo>

/** A GitHub repository the server's GitHub login can see (to add as a project without typing its URL). */
export const GitHubRepo = z.object({
  /** owner/name */
  fullName: z.string(),
  /** the https clone URL */
  url: z.string(),
  description: z.string().nullable(),
  private: z.boolean(),
  pushedAt: Timestamp.nullable(),
  /** the project already made from it, if any */
  projectId: z.string().nullable(),
})
export type GitHubRepo = z.infer<typeof GitHubRepo>

/**
 * A login running on the server. The phone shows the link and the code the CLI printed; for a CLI that asks for a
 * code back (Claude), the phone sends it with account.login.input.
 */
export const LoginSession = z.object({
  id: z.string(),
  tool: AccountTool,
  state: z.enum(['starting', 'waiting', 'done', 'failed', 'canceled']),
  url: z.string().nullable(),
  code: z.string().nullable(),
  /** the CLI waits for a code pasted back */
  needsCode: z.boolean(),
  /** the CLI's last output, escape codes removed (never holds what the owner pasted) */
  output: z.string(),
  startedAt: Timestamp,
  endedAt: Timestamp.nullable(),
})
export type LoginSession = z.infer<typeof LoginSession>

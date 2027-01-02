/**
 * THE command registry. The CLI is the API: the same commands serve the CLI, the web client, the phone, agents and
 * (through approvals) peers. Every client calls `POST /v1/cmd {cmd, args, idempotencyKey}` (api.ts); principiad
 * validates args with `args`, checks `scope`, applies `approval`, dedupes by idempotency key, runs the handler,
 * validates the answer with `result` and audits it.
 *
 * Adding a command is a minor protocol bump; renaming or removing one is a major one.
 */
import { IMAGE_ID, IMAGE_MAX_PARTS, IMAGE_PART_CHARS } from './images.ts'
import { z } from 'zod'
import { Connector, ConnectorSlug } from './connectors.ts'
import {
  AccountInfo,
  GitHubRepo,
  AccountTool,
  Agent,
  AgentCli,
  Avatar,
  LoginSession,
  MachineInfo,
  PermissionMode,
  AgentLimits,
  AgentState,
  Approval,
  AuditEvent,
  Backup,
  Contact,
  ContactPolicy,
  Device,
  DevicePlatform,
  ImportPlan,
  InboxItem,
  Invite,
  Later,
  LibraryItem,
  SessionDigest,
  SessionHit,
  SessionMessage,
  MissedPolicy,
  OverlapPolicy,
  PairingQr,
  PeerMessage,
  PresenceProof,
  Project,
  QueueState,
  Routine,
  RoutineTrigger,
  Run,
  RunStatus,
  RuntimeInfo,
  ServerStatus,
  Share,
  TimeZone,
  CronExpr,
  Subagent,
  VmResize,
  VmStatus,
  TranscriptItem,
  Worktree,
} from './entities.ts'
import {
  AgentId,
  ApprovalId,
  ContactId,
  DeviceId,
  InboxItemId,
  LaterId,
  LoginId,
  PairingId,
  ProjectId,
  PublicKey32,
  RoutineId,
  ShareId,
  Timestamp,
  WorktreeId,
} from './ids.ts'

/**
 * Who may call a command (each level includes the ones above it in power):
 *  public  anyone who can reach principiad (only pairing completion and invite redemption, which carry their own secret)
 *  guest   a share token (Watch / Work here link): only on the shared agent
 *  agent   an agent's token: only inside its own project; a sandboxed agent only on itself
 *  owner   the owner: a paired device, or the CLI on the server over the 0600 unix socket
 */
export const Scope = z.enum(['public', 'guest', 'agent', 'owner'])
export type Scope = z.infer<typeof Scope>

/**
 * none        runs at once for anyone in scope
 * agent       runs at once for the owner; an agent's call waits for the owner's approval (status pending_approval)
 * presence    risky (money, deletes, sends): every caller needs an approval decided with Face ID (PresenceProof)
 */
export const ApprovalPolicy = z.enum(['none', 'agent', 'presence'])
export type ApprovalPolicy = z.infer<typeof ApprovalPolicy>

export interface CommandSpec<N extends string = string, A extends z.ZodType = z.ZodType, R extends z.ZodType = z.ZodType> {
  name: N
  summary: string
  args: A
  result: R
  scope: Scope
  approval: ApprovalPolicy
  /** false: reads; true: the call changes state and must carry an idempotency key */
  mutates: boolean
  /**
   * true: running it twice with the same args has the same effect as once, even with different keys (reads, set-to
   * value). false: only the idempotency key prevents a double (launch, send, create).
   */
  idempotent: boolean
  /** long-poll: the call may hold the request open up to this many seconds (agent.wait) */
  maxWaitS?: number
}

function cmd<N extends string, A extends z.ZodType, R extends z.ZodType>(spec: CommandSpec<N, A, R>): CommandSpec<N, A, R> {
  return spec
}

const empty = z.strictObject({})
const ok = z.object({ ok: z.literal(true) })
const limit = z.number().int().min(1).max(500).default(50)
/** opaque paging cursor (the server's own encoding) */
const cursor = z.string().max(512)
const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), next: cursor.nullable() })

/** Something a person saw in an app: how long a message took, a call that failed, a crash. Never what they wrote. */
export const ClientEvent = z.object({
  at: z.iso.datetime(),
  /** timing: measured every time; slow: a call over the limit; offline: how long the connection was gone */
  kind: z.enum(['timing', 'slow', 'error', 'crash', 'offline']),
  what: z.string().min(1).max(200),
  ms: z.number().int().min(0).optional(),
  detail: z.string().max(1000).optional(),
  /** how many times in a row */
  times: z.number().int().min(2).optional(),
})
export type ClientEvent = z.infer<typeof ClientEvent>

const read = { mutates: false, idempotent: true, approval: 'none' } as const

/** A worktree choice for agent.launch: a fresh one (default), an existing one, or the project's main checkout. */
export const WorktreeChoice = z.union([z.literal('new'), z.literal('main'), WorktreeId])

/** base64 characters per part: a part must fit one relay frame (1 MiB) after two more base64 passes */
export const VOICE_PART_CHARS = 96_000
export const VOICE_MAX_PARTS = 120

export const COMMANDS = [
  // ---- status ------------------------------------------------------------------------------------------------
  cmd({ name: 'status', summary: 'Server, daemon, queue, agents and runtimes at a glance', args: empty, result: ServerStatus, scope: 'agent', ...read }),
  cmd({
    name: 'server.size',
    summary: "Whether the VM's size can be changed from here, the size it has and any change going on",
    args: empty,
    /** null: this VM is not one the relay can change */
    result: z.object({ vm: VmStatus.nullable() }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'server.resize',
    summary: 'Change the size of the VM: it goes off for a few minutes and comes back with its files and chats. Only from a paired device',
    args: VmResize,
    result: VmStatus,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({ name: 'server.machine', summary: "The server's CPU, memory and disk: how big it is and how much is in use", args: empty, result: MachineInfo, scope: 'owner', ...read }),

  cmd({
    name: 'client.report',
    summary: 'What the person saw in an app (times, failed calls, crashes), kept on this server only',
    args: z.object({ app: z.enum(['web', 'mac', 'ios', 'android']), events: z.array(ClientEvent).min(1).max(100) }),
    result: ok,
    scope: 'owner',
    // a note in a log, not a change: a lost answer may write it twice
    ...read,
  }),
  cmd({
    name: 'client.log',
    summary: 'What people saw in the apps, oldest first: slow or failed calls, crashes, how long messages took',
    args: z.object({
      since: z.iso.datetime().optional(),
      /** only what went wrong, without the times measured on every message */
      problems: z.boolean().default(false),
      limit,
    }),
    result: z.object({ items: z.array(ClientEvent.extend({ app: z.string(), deviceId: z.string().nullable() })) }),
    scope: 'owner',
    ...read,
  }),

  // ---- voice -------------------------------------------------------------------------------------------------
  cmd({
    name: 'voice.transcribe',
    summary: 'Turn a voice note into text, in the language spoken. Sent in parts; the last part answers with the text',
    args: z.object({
      /** one per recording; sending a part again (a retry) is safe */
      uploadId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
      part: z.number().int().min(0).max(VOICE_MAX_PARTS - 1),
      parts: z.number().int().min(1).max(VOICE_MAX_PARTS),
      mime: z.enum(['audio/mp4', 'audio/webm', 'audio/ogg', 'audio/wav']),
      /** base64 of this slice of the file */
      audio: z.base64().min(1).max(VOICE_PART_CHARS),
    }),
    /** null until every part arrived; '' when nothing was said */
    result: z.object({ text: z.string().nullable() }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'image.upload',
    summary: 'Keep a picture for a message. Sent in parts; the last part answers with its path (see withImages)',
    args: z.object({
      /** one per picture; sending a part again (a retry) is safe */
      uploadId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
      part: z.number().int().min(0).max(IMAGE_MAX_PARTS - 1),
      parts: z.number().int().min(1).max(IMAGE_MAX_PARTS),
      mime: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
      /** base64 of this slice of the file */
      data: z.base64().min(1).max(IMAGE_PART_CHARS),
    }),
    /** null until every part arrived */
    result: z.object({ path: z.string().nullable() }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'image.get',
    summary: 'A picture sent in a message, in parts',
    args: z.object({ id: z.string().regex(IMAGE_ID), part: z.number().int().min(0).default(0) }),
    result: z.object({ mime: z.string(), part: z.number().int(), parts: z.number().int(), data: z.string() }),
    scope: 'owner',
    ...read,
  }),

  // ---- projects ----------------------------------------------------------------------------------------------
  cmd({
    name: 'project.list',
    summary: 'List projects',
    args: z.object({ includeArchived: z.boolean().default(false) }),
    result: z.object({ items: z.array(Project) }),
    scope: 'agent',
    ...read,
  }),
  cmd({ name: 'project.get', summary: 'Show one project', args: z.object({ projectId: ProjectId }), result: Project, scope: 'agent', ...read }),
  cmd({
    name: 'project.add',
    summary: 'Add a project from a git URL (cloned on the server), an existing path on the server, or empty (a new git repo)',
    args: z
      .object({
        name: z.string().min(1).max(80),
        repoUrl: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        /** a new empty git repo on the server, for work that has no GitHub repo yet */
        empty: z.boolean().optional(),
        defaultBranch: z.string().min(1).optional(),
      })
      .refine((a) => [Boolean(a.repoUrl), Boolean(a.path), Boolean(a.empty)].filter(Boolean).length === 1, 'give exactly one of repoUrl, path or empty'),
    result: Project,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'project.update',
    summary: 'Rename a project or change its default branch',
    args: z.object({ projectId: ProjectId, name: z.string().min(1).max(80).optional(), defaultBranch: z.string().min(1).optional() }),
    result: Project,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'project.archive',
    summary: 'Archive a project (its agents must be ended; files stay on disk)',
    args: z.object({ projectId: ProjectId }),
    result: Project,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'project.env.set',
    summary: "Set one of a project's env vars (injected only at spawn; never logged, never in prompts)",
    args: z.object({ projectId: ProjectId, key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), value: z.string().max(65536) }),
    result: z.object({ envKeys: z.array(z.string()) }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'project.env.unset',
    summary: "Remove one of a project's env vars",
    args: z.object({ projectId: ProjectId, key: z.string().min(1) }),
    result: z.object({ envKeys: z.array(z.string()) }),
    scope: 'owner',
    approval: 'presence',
    mutates: true,
    idempotent: true,
  }),

  // ---- worktrees ---------------------------------------------------------------------------------------------
  cmd({
    name: 'worktree.list',
    summary: 'List worktrees',
    args: z.object({ projectId: ProjectId.optional(), includeRemoved: z.boolean().default(false) }),
    result: z.object({ items: z.array(Worktree) }),
    scope: 'agent',
    ...read,
  }),
  cmd({
    name: 'worktree.create',
    summary: 'Create a worktree (one per task) with its own branch and port',
    args: z.object({ projectId: ProjectId, branch: z.string().min(1).optional(), baseRef: z.string().min(1).optional() }),
    result: Worktree,
    scope: 'agent',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'worktree.remove',
    summary: 'Remove a worktree (refused while an agent runs in it; force drops uncommitted changes)',
    args: z.object({ worktreeId: WorktreeId, force: z.boolean().default(false) }),
    result: Worktree,
    scope: 'owner',
    approval: 'presence',
    mutates: true,
    idempotent: true,
  }),

  // ---- agents ------------------------------------------------------------------------------------------------
  cmd({
    name: 'agent.launch',
    summary: 'Launch an agent (an agent calling this launches a worker: parentId is the caller)',
    args: z.object({
      projectId: ProjectId,
      prompt: z.string().min(1).max(200_000),
      name: z.string().min(1).max(80).optional(),
      cli: AgentCli.default('claude'),
      model: z.string().min(1).optional(),
      /** Claude Code --permission-mode; omitted: the server default (PRINCIPIA_PERMISSION_MODE) */
      permissionMode: PermissionMode.optional(),
      worktree: WorktreeChoice.default('new'),
      limits: AgentLimits.partial().optional(),
    }),
    result: Agent,
    scope: 'agent',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'agent.list',
    summary: 'List agents',
    args: z.object({
      projectId: ProjectId.optional(),
      states: z.array(AgentState).optional(),
      parentId: AgentId.optional(),
      /** true: only pinned agents (the chat list's Pinned section, however old they are) */
      pinned: z.boolean().optional(),
      limit,
      cursor: cursor.optional(),
    }),
    result: page(Agent),
    scope: 'agent',
    ...read,
  }),
  cmd({ name: 'agent.get', summary: 'Show one agent', args: z.object({ agentId: AgentId }), result: Agent, scope: 'guest', ...read }),
  cmd({
    name: 'agent.send',
    summary: 'Send a message to an agent (owner, another agent, or a Work-here guest); queued if it is busy',
    args: z.object({ agentId: AgentId, text: z.string().min(1).max(200_000) }),
    result: z.object({ agent: Agent, delivery: z.enum(['delivered', 'queued', 'resumed']) }),
    scope: 'guest',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'agent.update',
    summary: "Rename an agent or set its picture (null clears it); a routine run's picture becomes the routine's",
    args: z.object({ agentId: AgentId, name: z.string().trim().min(1).max(80).optional(), avatar: Avatar.nullable().optional() }),
    result: Agent,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'agent.pin',
    summary: 'Pin a chat to the top of the chat list, or unpin it',
    args: z.object({ agentId: AgentId, pinned: z.boolean() }),
    result: Agent,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'agent.later',
    summary: 'Send a message to an agent at a later time (delivered like agent.send; the inbox says if it could not be)',
    args: z.object({ agentId: AgentId, at: Timestamp, text: z.string().trim().min(1).max(200_000) }),
    result: Later,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'agent.later.list',
    summary: 'List messages for later (soonest first), of one agent or all',
    args: z.object({ agentId: AgentId.optional(), pendingOnly: z.boolean().default(true), limit }),
    result: z.object({ items: z.array(Later) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'agent.later.cancel',
    summary: 'Cancel a message for later before it is sent',
    args: z.object({ laterId: LaterId }),
    result: Later,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'agent.read',
    summary: "Read an agent's transcript, oldest first, after a cursor",
    args: z.object({ agentId: AgentId, after: z.number().int().min(-1).default(-1), limit }),
    result: z.object({ items: z.array(TranscriptItem), lastSeq: z.number().int().min(-1) }),
    scope: 'guest',
    ...read,
  }),
  cmd({
    name: 'agent.subagents',
    summary: "The CLI's own subagents of an agent, running ones first, then the latest: name, model, time, tokens",
    args: z.object({ agentId: AgentId, limit }),
    result: z.object({ items: z.array(Subagent), running: z.number().int().min(0), total: z.number().int().min(0), tokens: z.number().int().min(0) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'agent.wait',
    summary: 'Wait until an agent reaches one of the given states (default: anything but busy/compacting)',
    args: z.object({
      agentId: AgentId,
      until: z.array(AgentState).min(1).default(['idle', 'needs_input', 'needs_permission', 'done', 'failed', 'interrupted']),
      timeoutS: z.number().int().min(0).max(600).default(300),
    }),
    result: z.object({ agent: Agent, timedOut: z.boolean() }),
    scope: 'agent',
    ...read,
    maxWaitS: 600,
  }),
  cmd({
    name: 'agent.clear',
    summary: 'Mark a chat done: it leaves the chat lists (not stopped) until something new happens in it; cleared false brings it back',
    args: z.object({ agentId: AgentId, cleared: z.boolean().default(true) }),
    result: Agent,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'agent.stop',
    summary: 'Stop an agent (its process ends; state done or failed with reason stopped)',
    args: z.object({ agentId: AgentId, reason: z.string().max(500).optional() }),
    result: Agent,
    scope: 'agent',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'agent.resume',
    summary: 'Resume an interrupted or ended agent in its conversation (claude --resume), with a note',
    args: z.object({ agentId: AgentId, note: z.string().max(20_000).optional() }),
    result: Agent,
    scope: 'agent',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'agent.report',
    summary: 'An agent reports its own outcome (done or failed) with a summary; ends it once its turn ends',
    args: z.object({ status: z.enum(['done', 'failed']), summary: z.string().min(1).max(20_000), agentId: AgentId.optional() }),
    result: Agent,
    scope: 'agent',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'terminal.take',
    summary: "Become the one writer of an agent's terminal (the previous writer becomes a viewer)",
    /** connId: the caller's /v1/stream connection (its hello's connId); without it the whole device is the writer */
    args: z.object({ agentId: AgentId, connId: z.string().min(1).max(64).optional() }),
    /** writer: see writerId in api.ts */
    result: z.object({ agentId: AgentId, writer: z.string() }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),

  cmd({
    name: 'terminal.get',
    summary: "Who writes an agent's terminal now, and the PTY's size (null when no process runs)",
    args: z.object({ agentId: AgentId }),
    result: z.object({
      agentId: AgentId,
      writer: z.string().nullable(),
      size: z.object({ cols: z.number().int(), rows: z.number().int() }).nullable(),
    }),
    scope: 'guest',
    ...read,
  }),

  // ---- runs --------------------------------------------------------------------------------------------------
  cmd({
    name: 'run.list',
    summary: 'List runs (newest first)',
    args: z.object({ agentId: AgentId.optional(), routineId: RoutineId.optional(), status: RunStatus.optional(), limit, cursor: cursor.optional() }),
    result: page(Run),
    scope: 'agent',
    ...read,
  }),

  // ---- queue -------------------------------------------------------------------------------------------------
  cmd({ name: 'queue.status', summary: 'Show the run queue', args: empty, result: QueueState, scope: 'agent', ...read }),
  cmd({
    name: 'queue.pause',
    summary: 'Pause the run queue (running agents continue; nothing new starts)',
    args: z.object({ reason: z.string().max(200).optional() }),
    result: QueueState,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({ name: 'queue.resume', summary: 'Resume the run queue', args: empty, result: QueueState, scope: 'owner', approval: 'none', mutates: true, idempotent: true }),

  // ---- approvals ---------------------------------------------------------------------------------------------
  cmd({
    name: 'approval.list',
    summary: 'List approvals',
    args: z.object({ status: z.array(z.enum(['pending', 'approved', 'denied', 'expired', 'canceled'])).optional(), limit, cursor: cursor.optional() }),
    result: page(Approval),
    scope: 'owner',
    ...read,
  }),
  cmd({ name: 'approval.get', summary: 'Show one approval in full', args: z.object({ approvalId: ApprovalId }), result: Approval, scope: 'owner', ...read }),
  cmd({
    name: 'approval.decide',
    summary: 'Approve or deny (risky approvals need a presence proof from the phone)',
    args: z.object({ approvalId: ApprovalId, decision: z.enum(['approve', 'deny']), note: z.string().max(2000).optional(), presence: PresenceProof.optional() }),
    result: Approval,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),

  // ---- inbox -------------------------------------------------------------------------------------------------
  cmd({
    name: 'inbox.list',
    summary: 'List inbox items (newest first)',
    args: z.object({ unresolvedOnly: z.boolean().default(true), limit, cursor: cursor.optional() }),
    result: page(InboxItem),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'inbox.read',
    summary: 'Mark inbox items read',
    args: z.object({ itemIds: z.array(InboxItemId).min(1).max(500) }),
    result: z.object({ updated: z.number().int().min(0) }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'inbox.resolve',
    summary: 'Resolve an inbox item (approval items resolve when the approval is decided)',
    args: z.object({ itemId: InboxItemId }),
    result: InboxItem,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),

  // ---- routines ----------------------------------------------------------------------------------------------
  cmd({
    name: 'routine.list',
    summary: 'List routines',
    args: z.object({ projectId: ProjectId.optional(), enabled: z.boolean().optional() }),
    result: z.object({ items: z.array(Routine) }),
    scope: 'agent',
    ...read,
  }),
  cmd({ name: 'routine.get', summary: 'Show one routine', args: z.object({ routineId: RoutineId }), result: Routine, scope: 'agent', ...read }),
  cmd({
    name: 'routine.create',
    summary: 'Create a routine (cron in its own IANA time zone)',
    args: z.object({
      projectId: ProjectId,
      name: z.string().min(1).max(120),
      prompt: z.string().min(1).max(100_000),
      trigger: RoutineTrigger,
      cli: AgentCli.default('claude'),
      model: z.string().min(1).optional(),
      /** Claude Code --permission-mode for its runs; omitted: the server default */
      permissionMode: PermissionMode.optional(),
      missedPolicy: MissedPolicy.default('run_once'),
      overlapPolicy: OverlapPolicy.default('skip'),
      worktree: z.boolean().default(true),
      limits: AgentLimits.partial().optional(),
      enabled: z.boolean().default(true),
      /** set by the v1 importer (moveRoutine): which v1 schedule this replaces; one routine per v1 schedule */
      importedFrom: z.object({ v1ScheduleId: z.string().min(1), importedAt: Timestamp }).optional(),
      /** set by the v1 importer: v1's last fire, so the run_once catch-up never repeats a slot v1 already ran */
      lastRunAt: Timestamp.nullable().optional(),
    }),
    result: Routine,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'routine.update',
    summary: 'Change a routine',
    args: z.object({
      routineId: RoutineId,
      name: z.string().min(1).max(120).optional(),
      prompt: z.string().min(1).max(100_000).optional(),
      trigger: RoutineTrigger.optional(),
      cli: AgentCli.optional(),
      model: z.string().min(1).nullable().optional(),
      permissionMode: PermissionMode.nullable().optional(),
      missedPolicy: MissedPolicy.optional(),
      overlapPolicy: OverlapPolicy.optional(),
      worktree: z.boolean().optional(),
      limits: AgentLimits.partial().optional(),
    }),
    result: Routine,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({ name: 'routine.enable', summary: 'Enable a routine', args: z.object({ routineId: RoutineId }), result: Routine, scope: 'owner', approval: 'none', mutates: true, idempotent: true }),
  cmd({ name: 'routine.disable', summary: 'Disable a routine', args: z.object({ routineId: RoutineId }), result: Routine, scope: 'owner', approval: 'none', mutates: true, idempotent: true }),
  cmd({
    name: 'routine.delete',
    summary: 'Delete a routine (its runs stay in history)',
    args: z.object({ routineId: RoutineId }),
    result: ok,
    scope: 'owner',
    approval: 'presence',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'routine.run',
    summary: 'Run a routine now (outside its schedule; overlap policy still applies)',
    args: z.object({ routineId: RoutineId }),
    result: Run,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'routine.preview',
    summary: 'The next fire times of a cron in a time zone (DST rules applied)',
    args: z.object({ cron: CronExpr, tz: TimeZone, from: Timestamp.optional(), count: z.number().int().min(1).max(50).default(5) }),
    result: z.object({ times: z.array(Timestamp) }),
    scope: 'agent',
    ...read,
  }),

  // ---- library -----------------------------------------------------------------------------------------------
  cmd({
    name: 'library.list',
    summary: 'What agents produced, newest first: reports of finished agents and the links they left (PRs, issues, pages)',
    /** limit counts agents (each brings its report and links); before: the previous page's next */
    args: z.object({ projectId: ProjectId.optional(), limit: z.number().int().min(1).max(200).default(50), before: cursor.optional() }),
    result: page(LibraryItem),
    scope: 'owner',
    ...read,
  }),

  // ---- sessions: search past Claude Code / Codex sessions and continue one -------------------------------------
  cmd({
    name: 'session.search',
    summary: "Search the Claude Code and Codex sessions on the server (and those other machines sent): every word must match; no query lists the latest",
    args: z.object({
      query: z.string().trim().max(500).default(''),
      cli: AgentCli.optional(),
      /** 'server', or a machine name from session.machines */
      machine: z.string().min(1).max(200).optional(),
      projectId: ProjectId.optional(),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    result: z.object({ items: z.array(SessionHit), /** the server is still reading session files: results may grow */ indexing: z.boolean() }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'session.get',
    summary: "One session and its conversation (user and assistant text; tools left out), newest `limit` messages",
    args: z.object({ key: z.string().min(1).max(500), limit: z.number().int().min(1).max(2000).default(400) }),
    result: z.object({ session: SessionHit, messages: z.array(SessionMessage), /** older messages left out */ truncated: z.boolean() }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'session.continue',
    summary:
      'Continue a session as a Principia agent: a server session resumes exactly (claude --resume / codex resume); another machine\'s is handed to a new agent with its conversation as context',
    args: z.object({
      key: z.string().min(1).max(500),
      prompt: z.string().trim().min(1).max(200_000),
      /** where it runs; default: the session's own project (by cwd or repo). Required when none matches. */
      projectId: ProjectId.optional(),
      permissionMode: PermissionMode.optional(),
    }),
    result: Agent,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'session.machines',
    summary: 'The machines whose sessions this server knows: the server itself and each device that sent some, with counts',
    args: empty,
    result: z.object({ items: z.array(z.object({ machine: z.string(), sessions: z.number().int(), lastSyncAt: Timestamp.nullable() })) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'session.import',
    summary: "Send some of this machine's sessions to the server (text only) so they can be searched and continued from anywhere",
    args: z.object({
      /** shown as the session's machine, e.g. "Mac"; defaults to the calling device's name */
      machine: z.string().trim().min(1).max(80).optional(),
      items: z.array(SessionDigest).min(1).max(200),
    }),
    result: z.object({ imported: z.number().int() }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'session.import.state',
    summary: "What the server already holds from a machine: sessionId -> updatedAt, so the sender sends only what changed",
    args: z.object({ machine: z.string().trim().min(1).max(80).optional() }),
    result: z.object({ machine: z.string(), items: z.record(z.string(), Timestamp) }),
    scope: 'owner',
    ...read,
  }),

  // ---- accounts: the CLIs' logins on the server ---------------------------------------------------------------
  cmd({
    name: 'account.list',
    summary: 'Which CLIs are logged in on the server (Claude Code, Codex, GitHub, vibiz)',
    args: empty,
    result: z.object({ items: z.array(AccountInfo) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'connector.list',
    summary: 'The apps (Linear, Notion, …) agents on this server can use, and sign-ins under way',
    args: empty,
    /** callbackUrl: where sign-ins come back, for an app whose client the owner makes (Slack) */
    result: z.object({ items: z.array(Connector), callbackUrl: z.string().optional() }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'connector.connect',
    summary: 'Connect an app for every agent: one from the catalog by slug, or any MCP server by address. Returns the sign-in page to open, if it needs one',
    args: z.object({
      slug: ConnectorSlug,
      /** not in the catalog: its MCP address */
      address: z.string().trim().max(2000).optional(),
      name: z.string().trim().min(1).max(60).optional(),
      /** an API key or token, for apps without a sign-in page */
      key: z.string().trim().min(1).max(8192).optional(),
      /** the owner's own OAuth client, for apps that register none (Slack); remembered once it worked */
      clientId: z.string().trim().min(1).max(500).optional(),
      clientSecret: z.string().trim().min(1).max(500).optional(),
    }),
    result: z.object({ connector: Connector, authUrl: z.string().nullable() }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'connector.remove',
    summary: 'Disconnect an app, or stop a sign-in under way',
    args: z.object({ slug: ConnectorSlug }),
    result: z.object({ items: z.array(Connector) }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'github.repos',
    summary: "The GitHub repos the server's GitHub login can see, most recently pushed first, to pick one as a project",
    args: z.object({ query: z.string().trim().max(200).default(''), limit: z.number().int().min(1).max(100).default(30) }),
    result: z.object({ loggedIn: z.boolean(), items: z.array(GitHubRepo) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'account.login.start',
    summary: "Start a CLI's login on the server: returns the link and code to open on the phone",
    args: z.object({ tool: AccountTool }),
    result: LoginSession,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({ name: 'account.login.get', summary: 'Show a running login', args: z.object({ loginId: LoginId }), result: LoginSession, scope: 'owner', ...read }),
  cmd({
    name: 'account.login.input',
    summary: 'Send the code the login page showed back to the CLI (Claude)',
    args: z.object({ loginId: LoginId, text: z.string().trim().min(1).max(4096) }),
    result: LoginSession,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'account.login.cancel',
    summary: 'Stop a running login',
    args: z.object({ loginId: LoginId }),
    result: LoginSession,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),

  // ---- devices and pairing -----------------------------------------------------------------------------------
  cmd({
    name: 'device.pair.start',
    summary: 'Start pairing a device: returns the QR payload (5 minutes, one use)',
    args: z.object({ name: z.string().min(1).max(80).optional() }),
    result: z.object({ pairingId: PairingId, qr: PairingQr, uri: z.string() }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'device.pair.complete',
    summary: 'A device completes pairing with the QR secret and its public keys; gets its device token once',
    args: z.object({
      pairingId: PairingId,
      secret: z.string().min(16),
      name: z.string().min(1).max(80),
      platform: DevicePlatform,
      signPublicKey: PublicKey32,
      boxPublicKey: PublicKey32,
    }),
    result: z.object({ device: Device, token: z.string().min(32) }),
    scope: 'public',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'device.list',
    summary: 'List paired devices',
    args: z.object({ includeRevoked: z.boolean().default(false) }),
    result: z.object({ items: z.array(Device) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'device.revoke',
    summary: "Revoke a device: its token and keys stop working at once; its push token is dropped",
    args: z.object({ deviceId: DeviceId }),
    result: Device,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'push.register',
    summary: "Register the calling device's push token (stored at the relay; pushes carry no content)",
    args: z.object({ provider: z.enum(['apns', 'fcm', 'expo']), token: z.string().min(1).max(4096) }),
    result: ok,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),

  // ---- people: invites, contacts, peer messages, shares ------------------------------------------------------
  cmd({
    name: 'invite.create',
    summary: 'Invite a coworker: a one-time link (24h) or a short code (1h)',
    args: z.object({ kind: z.enum(['link', 'code']).default('link') }),
    result: Invite,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'invite.accept',
    summary: "Redeem a coworker's invite link or code: both servers add each other as contacts",
    args: z.object({ invite: z.string().min(4).max(2048), name: z.string().min(1).max(80).optional() }),
    result: Contact,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'contact.list',
    summary: 'List contacts',
    args: z.object({ includeRevoked: z.boolean().default(false) }),
    result: z.object({ items: z.array(Contact) }),
    scope: 'owner',
    ...read,
  }),
  cmd({ name: 'contact.get', summary: 'Show one contact', args: z.object({ contactId: ContactId }), result: Contact, scope: 'owner', ...read }),
  cmd({
    name: 'contact.update',
    summary: "Rename a contact or change its policy (which agents it may message, approval, rate)",
    args: z.object({ contactId: ContactId, name: z.string().min(1).max(80).optional(), policy: ContactPolicy.partial().optional() }),
    result: Contact,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'contact.revoke',
    summary: 'Revoke a contact: nothing from them is accepted; they are told (revoke message)',
    args: z.object({ contactId: ContactId }),
    result: Contact,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'peer.send',
    summary: "Ask a contact's agent (by name); the answer comes back as a peer reply in the inbox",
    args: z.object({ contactId: ContactId, toAgent: z.string().min(1).max(80), text: z.string().min(1).max(100_000) }),
    result: PeerMessage,
    scope: 'agent',
    approval: 'agent',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'peer.list',
    summary: 'List peer messages (in and out)',
    args: z.object({ contactId: ContactId.optional(), direction: z.enum(['in', 'out']).optional(), limit, cursor: cursor.optional() }),
    result: page(PeerMessage),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'share.create',
    summary: 'Share an agent chat: Watch (read-only live) or Work here, with a contact or as a limited web guest link',
    args: z.object({
      agentId: AgentId,
      mode: z.enum(['watch', 'work']),
      contactId: ContactId.optional(),
      expiresInH: z.number().int().min(1).max(24 * 30).default(24),
    }),
    result: Share,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: false,
  }),
  cmd({
    name: 'share.list',
    summary: 'List shares',
    args: z.object({ agentId: AgentId.optional(), includeRevoked: z.boolean().default(false) }),
    result: z.object({ items: z.array(Share) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'share.self',
    summary: 'A guest link: which agent it shares, Watch or Work here, until when (guests only)',
    args: z.object({}),
    /** agent: the shared agent as a guest sees it (no project, worktree, session, cost or limits) */
    result: z.object({ shareId: ShareId, mode: z.enum(['watch', 'work']), expiresAt: Timestamp, agent: Agent }),
    scope: 'guest',
    ...read,
  }),
  cmd({ name: 'share.revoke', summary: 'Revoke a share', args: z.object({ shareId: ShareId }), result: Share, scope: 'owner', approval: 'none', mutates: true, idempotent: true }),

  // ---- audit, backups, runtimes ------------------------------------------------------------------------------
  cmd({
    name: 'audit.list',
    summary: 'Read the audit log (newest first)',
    args: z.object({ cmd: z.string().optional(), actorKind: z.enum(['owner', 'agent', 'peer', 'guest', 'routine', 'system']).optional(), limit, cursor: cursor.optional() }),
    result: page(AuditEvent),
    scope: 'owner',
    ...read,
  }),
  cmd({ name: 'backup.run', summary: 'Make an encrypted backup now', args: empty, result: Backup, scope: 'owner', approval: 'none', mutates: true, idempotent: false }),
  cmd({
    name: 'backup.list',
    summary: 'List backups',
    args: z.object({ limit }),
    result: z.object({ items: z.array(Backup) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'backup.drill',
    summary: 'Restore drill: decrypt a backup into a scratch dir, open the database, check it, delete the scratch',
    args: z.object({ backupId: z.string().optional() }),
    result: z.object({ backup: Backup, ok: z.boolean(), checks: z.array(z.object({ name: z.string(), ok: z.boolean(), detail: z.string() })) }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'runtime.list',
    summary: 'Show the agent CLIs: pinned, installed and previous versions, login state',
    args: empty,
    result: z.object({ items: z.array(RuntimeInfo) }),
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'runtime.pin',
    summary: 'Install and pin a CLI version (the old one is kept for rollback)',
    args: z.object({ cli: AgentCli, version: z.string().regex(/^\d+\.\d+\.\d+([-.+][0-9A-Za-z.-]+)?$/) }),
    result: RuntimeInfo,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
  cmd({
    name: 'runtime.rollback',
    summary: 'Go back to the previously pinned CLI version',
    args: z.object({ cli: AgentCli }),
    result: RuntimeInfo,
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),

  // ---- v1 migration ------------------------------------------------------------------------------------------
  cmd({
    name: 'import.plan',
    summary: 'Read v1 hive.db read-only and propose a reviewable migration plan',
    args: z.object({ hiveDbPath: z.string().min(1).optional() }),
    result: ImportPlan,
    scope: 'owner',
    ...read,
  }),
  cmd({
    name: 'import.routine',
    summary: 'Move one v1 schedule: create and enable it in v2 and disable it in v1 in the same operation',
    args: z.object({
      v1ScheduleId: z.string().min(1),
      projectId: ProjectId,
      hiveDbPath: z.string().min(1).optional(),
      /** the owner's reviewed values for what the plan could not build (each clears that field's blocker) */
      overrides: z
        .object({ prompt: z.string().min(1).max(100_000).optional(), trigger: RoutineTrigger.optional(), cli: AgentCli.optional(), model: z.string().max(100).optional() })
        .optional(),
    }),
    result: z.object({ routine: Routine, v1Disabled: z.literal(true) }),
    scope: 'owner',
    approval: 'none',
    mutates: true,
    idempotent: true,
  }),
] as const

export type AnyCommand = (typeof COMMANDS)[number]
export type CommandName = AnyCommand['name']
export type CommandOf<N extends CommandName> = Extract<AnyCommand, { name: N }>
/** The args a caller sends (defaults optional). */
export type ArgsIn<N extends CommandName> = z.input<CommandOf<N>['args']>
/** The args a handler receives (defaults filled). */
export type ArgsOf<N extends CommandName> = z.output<CommandOf<N>['args']>
export type ResultOf<N extends CommandName> = z.output<CommandOf<N>['result']>

/** A handler table principiad must fill completely (a missing command is a type error). */
export type Handlers<Ctx> = { [N in CommandName]: (args: ArgsOf<N>, ctx: Ctx) => Promise<ResultOf<N>> }

const BY_NAME: ReadonlyMap<string, AnyCommand> = new Map(COMMANDS.map((c) => [c.name, c]))

export function getCommand(name: string): AnyCommand | undefined {
  return BY_NAME.get(name)
}

export function isCommandName(name: string): name is CommandName {
  return BY_NAME.has(name)
}

export const COMMAND_NAMES: readonly CommandName[] = COMMANDS.map((c) => c.name)

/** The order of scopes by power; a caller with scope S may call any command whose scope is <= S. */
const SCOPE_RANK: Record<Scope, number> = { public: 0, guest: 1, agent: 2, owner: 3 }
export function scopeAllows(caller: Scope, command: Scope): boolean {
  return SCOPE_RANK[caller] >= SCOPE_RANK[command]
}

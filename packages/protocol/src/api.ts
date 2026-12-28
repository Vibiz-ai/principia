/**
 * principiad's HTTP + WebSocket API. There is one command endpoint and one stream:
 *
 *   POST /v1/cmd       {cmd, args, idempotencyKey?, wait?} -> CmdResponse (always HTTP 200 for a well-formed
 *                      envelope; the HTTP status of an error is ERROR_CODES[code].http for proxies and curl)
 *   GET  /v1/stream    WebSocket: events and terminal bytes (StreamClientMsg / StreamServerMsg, JSON text frames)
 *   POST /v1/hook      Claude Code hooks and Codex notify (hooks.ts), from the agent's own machine only
 *   GET  /v1/health    {ok, protocol} without auth (for systemd and the CLI's "is it up")
 *   GET  /             the web client (packages/web build), same origin
 *
 * Transports: the CLI on the server uses a 0600 unix socket (owner, no token); agents use 127.0.0.1 with their
 * agent token; paired devices use Tailscale or the relay tunnel (relay.ts) with their device token; guests use a
 * share token. Nothing listens on a public interface.
 *
 * Auth header: `Authorization: Bearer <token>`. Protocol header: `X-Principia-Protocol: 2.0`.
 */
import { z } from 'zod'
import { Approval } from './entities.ts'
import { ErrorShape } from './errors.ts'
import { EventTopic, PrincipiaEvent } from './events.ts'
import { AgentId, IdempotencyKey } from './ids.ts'

export const API_PATHS = {
  cmd: '/v1/cmd',
  stream: '/v1/stream',
  hook: '/v1/hook',
  health: '/v1/health',
} as const

export const HEADERS = {
  protocol: 'x-principia-protocol',
  authorization: 'authorization',
} as const

/** Default TCP port of principiad (bound to 127.0.0.1 and the Tailscale address only). */
export const DEFAULT_PORT = 7433

/**
 * Where things live on the server. principiad and the session daemon share one run dir: $PRINCIPIA_RUN_DIR, else
 * /run/principia (system units) or %t/principia = /run/user/<uid>/principia (the shipped user units, needed for
 * systemd-run --user memory caps). The run dir must be 0700 and owned by the service user (principiad refuses to start
 * otherwise). principiad's own 0600 unix socket is SERVER_SOCKET_NAME in that dir; the daemon's is
 * daemon.daemonSocketName(proto).
 *
 * Over the socket, the owner is whoever presents the OWNER TOKEN: a random bearer principiad writes (0600) to
 * OWNER_TOKEN_NAME next to its socket on every start. The CLI reads it on its own; agents are given only their own
 * agent token (AGENT_ENV) and so act as agents. A socket caller with no token is `public`. The owner token is
 * accepted on the socket only, never over TCP.
 */
export const SERVER_SOCKET_NAME = 'principiad-v2.sock'
export const OWNER_TOKEN_NAME = 'owner.token'
/** Binary names on PATH (systemd units, `principia service install`, the CLI's "start the server"). */
export const BINARIES = { server: 'principiad', daemon: 'principia-daemon', cli: 'principia' } as const
/**
 * Terminal writer ids (terminal.take result, terminal.writer events): `conn:<connId>` for one /v1/stream connection
 * (terminal.take with connId), `device:<deviceId>` for every connection of a device, `socket` for the owner's unix
 * socket. A connection may type when the writer is its own conn id, or its device/socket id.
 */
export const writerId = {
  conn: (connId: string): string => `conn:${connId}`,
  device: (deviceId: string): string => `device:${deviceId}`,
  socket: 'socket',
} as const

/**
 * Env vars principiad puts in every agent's environment (besides the project's own .env, injected at spawn only):
 * the CLI inside an agent finds the server and authenticates with these.
 */
export const AGENT_ENV = {
  url: 'PRINCIPIA_URL',
  token: 'PRINCIPIA_TOKEN',
  agentId: 'PRINCIPIA_AGENT_ID',
  projectId: 'PRINCIPIA_PROJECT_ID',
  port: 'PORT',
} as const

/** Request and answer bodies are capped; bigger answers page (cursor) instead. */
export const MAX_REQUEST_BYTES = 1024 * 1024
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

export const CmdRequest = z.object({
  cmd: z.string().min(1).max(64),
  args: z.unknown().default({}),
  /** required for commands with `mutates: true`; the same key with the same args replays the first answer */
  idempotencyKey: IdempotencyKey.optional(),
  /**
   * seconds to hold the request open when the command needs an approval (0 = answer pending_approval at once);
   * the owner deciding within that time gets the real result in this same response
   */
  wait: z.number().int().min(0).max(600).default(0),
})
export type CmdRequest = z.infer<typeof CmdRequest>

export const CmdMeta = z.object({
  cmd: z.string(),
  /** the server's id for this call (also the audit event's) */
  requestId: z.string(),
  protocol: z.string(),
  /** this answer is the stored answer of an earlier call with the same idempotency key */
  replayed: z.boolean(),
  durationMs: z.number().int().min(0),
})
export type CmdMeta = z.infer<typeof CmdMeta>

export const CmdResponse = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), result: z.unknown(), meta: CmdMeta }),
  /** the call waits for the owner; poll approval.get, or repeat the call with the same key (and `wait`) */
  z.object({ status: z.literal('pending_approval'), approval: Approval, meta: CmdMeta }),
  z.object({ status: z.literal('error'), error: ErrorShape, meta: CmdMeta }),
])
export type CmdResponse = z.infer<typeof CmdResponse>

// ---------------------------------------------------------------------------------------------------------------
// WS /v1/stream
// ---------------------------------------------------------------------------------------------------------------

/**
 * Terminal offsets are the session daemon's ring offsets (daemon.ts): monotonic over the process's life, so a client
 * that saw up to N attaches with `from: N` and gets exactly the rest (or everything still kept, with `start` > N).
 * Terminal data is UTF-8 text as the PTY produced it.
 */
export const StreamClientMsg = z.discriminatedUnion('t', [
  z.object({ t: z.literal('hello'), protocol: z.string(), token: z.string().optional() }),
  z.object({ t: z.literal('sub'), topics: z.array(EventTopic).min(1), since: z.number().int().min(0).optional() }),
  z.object({ t: z.literal('unsub'), topics: z.array(EventTopic).min(1) }),
  z.object({ t: z.literal('term.attach'), agentId: AgentId, from: z.number().int().min(0).optional() }),
  z.object({ t: z.literal('term.detach'), agentId: AgentId }),
  /** refused unless this connection is the terminal's writer (terminal.take) */
  z.object({ t: z.literal('term.input'), agentId: AgentId, data: z.string().max(64 * 1024) }),
  z.object({ t: z.literal('term.resize'), agentId: AgentId, cols: z.number().int().min(10).max(1000), rows: z.number().int().min(5).max(500) }),
  z.object({ t: z.literal('ping'), id: z.number().int() }),
])
export type StreamClientMsg = z.infer<typeof StreamClientMsg>

export const LIVE_TOPIC = 'agent.live'

export const LiveMessage = z.object({
  agentId: AgentId,
  messageId: z.string(),
  /** the last message sent to the agent before this reply: the finished text shows up after it */
  afterSeq: z.number().int().min(-1),
  text: z.string(),
  final: z.boolean(),
})
export type LiveMessage = z.infer<typeof LiveMessage>

export const StreamServerMsg = z.discriminatedUnion('t', [
  z.object({ t: z.literal('hello'), protocol: z.string(), serverId: z.string(), seq: z.number().int().min(0), connId: z.string() }),
  z.object({ t: z.literal('event'), event: PrincipiaEvent }),
  /** the client's `since` is older than what the server keeps: refetch lists, then continue from `seq` */
  z.object({ t: z.literal('resync'), seq: z.number().int().min(0) }),
  z.object({
    t: z.literal('term.data'),
    agentId: AgentId,
    /** ring offset of the first unit of data */
    start: z.number().int().min(0),
    data: z.string(),
  }),
  z.object({ t: z.literal('term.exit'), agentId: AgentId, code: z.number().int().nullable(), signal: z.number().int().nullable() }),
  /** the PTY's size: sent on term.attach (before the replay) and whenever the writer resizes it */
  z.object({ t: z.literal('term.size'), agentId: AgentId, cols: z.number().int().min(1), rows: z.number().int().min(1) }),
  /**
   * The reply an agent is writing right now, whole so far (so a lost one costs nothing). Never stored: the finished
   * message arrives as a transcript item. Sent only to a connection that subscribed to LIVE_TOPIC by name ('*' does
   * not cover it): a client from before it existed ends its tunnel on a message it does not know.
   */
  z.object({ t: z.literal('agent.live'), live: LiveMessage }),
  z.object({ t: z.literal('error'), error: ErrorShape, ref: z.string().optional() }),
  z.object({ t: z.literal('pong'), id: z.number().int() }),
])
export type StreamServerMsg = z.infer<typeof StreamServerMsg>

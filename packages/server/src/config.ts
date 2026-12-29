import { existsSync } from 'node:fs'
import { homedir, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chatMemoryMb, daemon, DEFAULT_PORT, PermissionMode, SERVER_SOCKET_NAME } from '@principia/protocol'

/** packages/web's production build next to this package (pnpm --filter @principia/web build), if it exists */
function bundledWebDir(): string | null {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')
  return existsSync(join(dir, 'index.html')) ? dir : null
}

/**
 * Price per million tokens, for the daily budget. Cache reads and writes default to 0.1x and 1.25x the input price
 * when not given.
 */
export interface Price {
  inputPerMTok: number
  outputPerMTok: number
  cacheReadPerMTok?: number
  cacheWritePerMTok?: number
}

/**
 * Anthropic list prices (first-party API, USD per million tokens) by model id prefix; the longest matching prefix
 * wins. PRINCIPIA_PRICES (JSON, same shape) adds to or replaces these. Codex agents report no token usage, so they
 * are not priced (their budget is not enforced).
 */
export const DEFAULT_PRICES: Record<string, Price> = {
  'claude-fable-5-2': { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.2 },
  'claude-fable-5-1': { inputPerMTok: 10, outputPerMTok: 50 },
  'claude-fable-5': { inputPerMTok: 10, outputPerMTok: 50 },
  'claude-mythos-5-2': { inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.2 },
  'claude-mythos-5-1': { inputPerMTok: 10, outputPerMTok: 50 },
  'claude-mythos-5': { inputPerMTok: 10, outputPerMTok: 50 },
  'claude-opus-5-5': { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2 },
  'claude-opus-5': { inputPerMTok: 5, outputPerMTok: 25 },
  'claude-opus-4-8': { inputPerMTok: 5, outputPerMTok: 25 },
  'claude-opus-4-7': { inputPerMTok: 5, outputPerMTok: 25 },
  'claude-opus-4-6': { inputPerMTok: 5, outputPerMTok: 25 },
  'claude-sonnet-5-5': { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
  'claude-sonnet-5': { inputPerMTok: 2, outputPerMTok: 10 },
  'claude-sonnet-4-6': { inputPerMTok: 3, outputPerMTok: 15 },
  'claude-haiku-5-5': { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  'claude-haiku-4-5': { inputPerMTok: 1, outputPerMTok: 5 },
}

export interface Config {
  dataDir: string
  /** pictures sent in messages; agents may read it */
  imagesDir: string
  /** shared with the session daemon: $PRINCIPIA_RUN_DIR or /run/principia */
  runDir: string
  serverName: string
  /** TCP: bound to 127.0.0.1 (and the Tailscale address if given). Never 0.0.0.0. */
  host: string
  port: number
  tailnetHost: string | null
  /** 0600 unix socket for the owner's CLI on the server: <runDir>/principiad-v2.sock (protocol SERVER_SOCKET_NAME) */
  socketPath: string
  /** the session daemon's socket */
  daemonSocketPath: string
  /** what agents use to reach principiad (PRINCIPIA_URL) */
  agentUrl: string
  hookBin: string
  claudeBin: string
  codexBin: string
  ghBin: string
  vibizBin: string
  /** ports handed to worktrees: [first, last] */
  portRange: [number, number]
  /** global concurrency cap of the run queue (routine runs) */
  queueCap: number
  /** queued routine runs start up to this many seconds after their slot (spreads 27 jobs due at 09:00) */
  jitterMaxS: number
  /** a slot older than this when its tick comes counts as missed (the server was down) */
  missedGraceS: number
  /** refuse new agents when the data disk is this full */
  diskMaxUsedPct: number
  /** remove worktrees whose agents ended this long ago (only when clean) */
  worktreeRetentionDays: number
  backupDir: string
  backupKeepDaily: number
  webDir: string | null
  /** origins allowed to call /v1 cross-origin (PRINCIPIA_CORS_ORIGINS, comma-separated; the Mac app: app://principia) */
  corsOrigins: string[]
  relayUrl: string | null
  tailnetUrl: string | null
  prices: Record<string, Price>
  /** server default for AgentLimits.dailyBudgetUsd = null */
  defaultDailyBudgetUsd: number | null
  /** what an agent with no memory limit of its own may use */
  chatMemoryMb: number
  /** how long a held `wait` call or an agent-command approval may stay pending */
  approvalTtlS: number
  /** Claude Code's transcripts (<dir>/<project>/<session>.jsonl): the only files a hook's transcript_path may name */
  claudeProjectsDir: string
  /** Codex's home (PRINCIPIA_CODEX_HOME, default ~/.codex): its sessions/ and archived_sessions/ are indexed for search */
  codexHome: string
  /**
   * index this server's own Claude Code and Codex sessions for session.search (PRINCIPIA_INDEX_SESSIONS=0 turns it
   * off; off under vitest unless a test turns it on: a test must not read the developer's own sessions)
   */
  indexSessions: boolean
  /**
   * Claude Code's own config file (~/.claude.json). principiad marks each project's repo as trusted there, so a new
   * worktree never stops at the folder-trust prompt. null: never written (tests).
   */
  claudeJsonPath: string | null
  /**
   * Google Cloud API key for voice notes (PRINCIPIA_GOOGLE_API_KEY, the Gemini API, billed to the key's Google Cloud project); null: the
   * server's vibiz login transcribes. Agents never get it (agents.ts buildEnv is an allow list).
   */
  googleApiKey: string | null
  /** the Gemini model that transcribes (PRINCIPIA_VOICE_MODEL) */
  voiceModel: string
  /** names the owner says often, for the transcriber (PRINCIPIA_VOICE_WORDS, comma-separated) */
  voiceWords: string[]
  /** --permission-mode for agents launched without one (PRINCIPIA_PERMISSION_MODE); null: Claude Code's default */
  permissionMode: PermissionMode | null
}

function num(v: string | undefined, d: number): number {
  const n = v === undefined || v === '' ? NaN : Number(v)
  return Number.isFinite(n) ? n : d
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const dataDir = overrides.dataDir ?? env.PRINCIPIA_DATA_DIR ?? join(homedir(), '.principia')
  const runDir = env.PRINCIPIA_RUN_DIR ?? '/run/principia'
  const port = num(env.PRINCIPIA_PORT, DEFAULT_PORT)
  let prices: Record<string, Price> = { ...DEFAULT_PRICES }
  if (env.PRINCIPIA_PRICES) {
    try {
      prices = { ...prices, ...(JSON.parse(env.PRINCIPIA_PRICES) as Record<string, Price>) }
    } catch {
      /* keep the defaults */
    }
  }
  return {
    dataDir,
    imagesDir: join(dataDir, 'images'),
    runDir,
    serverName: env.PRINCIPIA_SERVER_NAME ?? 'principia',
    host: '127.0.0.1',
    port,
    tailnetHost: env.PRINCIPIA_TAILNET_HOST ?? null,
    socketPath: env.PRINCIPIA_SOCKET ?? join(runDir, SERVER_SOCKET_NAME),
    daemonSocketPath: env.PRINCIPIA_DAEMON_SOCKET ?? join(runDir, daemon.daemonSocketName()),
    agentUrl: env.PRINCIPIA_AGENT_URL ?? `http://127.0.0.1:${port}`,
    hookBin: env.PRINCIPIA_HOOK_BIN ?? 'principia',
    claudeBin: env.PRINCIPIA_CLAUDE_BIN ?? 'claude',
    codexBin: env.PRINCIPIA_CODEX_BIN ?? 'codex',
    ghBin: env.PRINCIPIA_GH_BIN ?? 'gh',
    vibizBin: env.PRINCIPIA_VIBIZ_BIN ?? 'vibiz',
    portRange: [num(env.PRINCIPIA_PORT_FIRST, 41000), num(env.PRINCIPIA_PORT_LAST, 41999)],
    queueCap: num(env.PRINCIPIA_QUEUE_CAP, 4),
    jitterMaxS: num(env.PRINCIPIA_JITTER_MAX_S, 90),
    missedGraceS: num(env.PRINCIPIA_MISSED_GRACE_S, 120),
    diskMaxUsedPct: num(env.PRINCIPIA_DISK_MAX_PCT, 90),
    worktreeRetentionDays: num(env.PRINCIPIA_WORKTREE_RETENTION_DAYS, 7),
    backupDir: env.PRINCIPIA_BACKUP_DIR ?? join(dataDir, 'backups'),
    backupKeepDaily: num(env.PRINCIPIA_BACKUP_KEEP, 14),
    webDir: env.PRINCIPIA_WEB_DIR ?? bundledWebDir(),
    corsOrigins: (env.PRINCIPIA_CORS_ORIGINS ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    relayUrl: env.PRINCIPIA_RELAY_URL ?? null,
    tailnetUrl: env.PRINCIPIA_TAILNET_URL ?? null,
    prices,
    chatMemoryMb: chatMemoryMb(totalmem()),
    defaultDailyBudgetUsd: env.PRINCIPIA_DAILY_BUDGET_USD ? num(env.PRINCIPIA_DAILY_BUDGET_USD, 0) : null,
    approvalTtlS: num(env.PRINCIPIA_APPROVAL_TTL_S, 24 * 3600),
    claudeProjectsDir: join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects'),
    codexHome: env.PRINCIPIA_CODEX_HOME ?? join(homedir(), '.codex'),
    indexSessions: env.PRINCIPIA_INDEX_SESSIONS ? env.PRINCIPIA_INDEX_SESSIONS !== '0' : !process.env.VITEST,
    // under vitest it is never the real file: a test must not trust folders in the developer's own Claude config
    claudeJsonPath: env.PRINCIPIA_CLAUDE_JSON ?? (process.env.VITEST ? null : join(env.CLAUDE_CONFIG_DIR ?? homedir(), '.claude.json')),
    googleApiKey: env.PRINCIPIA_GOOGLE_API_KEY || null,
    voiceModel: env.PRINCIPIA_VOICE_MODEL || 'gemini-3.8-flash',
    voiceWords: (env.PRINCIPIA_VOICE_WORDS ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    permissionMode: PermissionMode.safeParse(env.PRINCIPIA_PERMISSION_MODE).success ? (env.PRINCIPIA_PERMISSION_MODE as PermissionMode) : null,
    ...overrides,
  }
}

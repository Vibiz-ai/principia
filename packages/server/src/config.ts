import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { daemon, DEFAULT_PORT, SERVER_SOCKET_NAME } from '@principia/protocol'

/** packages/web's production build next to this package (pnpm --filter @principia/web build), if it exists */
function bundledWebDir(): string | null {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')
  return existsSync(join(dir, 'index.html')) ? dir : null
}

/** Price per million tokens, for the daily budget (no built-in prices: set PRINCIPIA_PRICES to enable budgets). */
export interface Price {
  inputPerMTok: number
  outputPerMTok: number
}

export interface Config {
  dataDir: string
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
  relayUrl: string | null
  tailnetUrl: string | null
  prices: Record<string, Price>
  /** server default for AgentLimits.dailyBudgetUsd = null */
  defaultDailyBudgetUsd: number | null
  /** how long a held `wait` call or an agent-command approval may stay pending */
  approvalTtlS: number
}

function num(v: string | undefined, d: number): number {
  const n = v === undefined || v === '' ? NaN : Number(v)
  return Number.isFinite(n) ? n : d
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const dataDir = overrides.dataDir ?? env.PRINCIPIA_DATA_DIR ?? join(homedir(), '.principia')
  const runDir = env.PRINCIPIA_RUN_DIR ?? '/run/principia'
  const port = num(env.PRINCIPIA_PORT, DEFAULT_PORT)
  let prices: Record<string, Price> = {}
  if (env.PRINCIPIA_PRICES) {
    try {
      prices = JSON.parse(env.PRINCIPIA_PRICES) as Record<string, Price>
    } catch {
      prices = {}
    }
  }
  return {
    dataDir,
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
    portRange: [num(env.PRINCIPIA_PORT_FIRST, 41000), num(env.PRINCIPIA_PORT_LAST, 41999)],
    queueCap: num(env.PRINCIPIA_QUEUE_CAP, 4),
    jitterMaxS: num(env.PRINCIPIA_JITTER_MAX_S, 90),
    missedGraceS: num(env.PRINCIPIA_MISSED_GRACE_S, 120),
    diskMaxUsedPct: num(env.PRINCIPIA_DISK_MAX_PCT, 90),
    worktreeRetentionDays: num(env.PRINCIPIA_WORKTREE_RETENTION_DAYS, 7),
    backupDir: env.PRINCIPIA_BACKUP_DIR ?? join(dataDir, 'backups'),
    backupKeepDaily: num(env.PRINCIPIA_BACKUP_KEEP, 14),
    webDir: env.PRINCIPIA_WEB_DIR ?? bundledWebDir(),
    relayUrl: env.PRINCIPIA_RELAY_URL ?? null,
    tailnetUrl: env.PRINCIPIA_TAILNET_URL ?? null,
    prices,
    defaultDailyBudgetUsd: env.PRINCIPIA_DAILY_BUDGET_USD ? num(env.PRINCIPIA_DAILY_BUDGET_USD, 0) : null,
    approvalTtlS: num(env.PRINCIPIA_APPROVAL_TTL_S, 24 * 3600),
    ...overrides,
  }
}

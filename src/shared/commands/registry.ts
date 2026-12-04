/**
 * CLI-FIRST.md §1 rule 1: ONE registry. Every IPC channel is the target of a command or listed in UI_ONLY with a
 * reason; the compile-time check below fails tsc when a channel is neither (the same idea as `_exhaustive` under
 * INVOKE_CHANNELS).
 */
import type { InvokeChannel } from '../ipc'
import type { TypedSpec } from './define'
import type { Caller, CommandSpec } from './types'
import { BUSINESS } from './nouns/business'
import { AGENT } from './nouns/agent'
import { CHAT } from './nouns/chat'
import { TASK } from './nouns/task'
import { PROJECT, TERMINAL, WORKTREE } from './nouns/project'
import { WORKFLOW } from './nouns/workflow'
import { MEMORY } from './nouns/memory'
import { CONNECTION, KEYS } from './nouns/keys'
import { BROWSER } from './nouns/browser'
import { SEARCH } from './nouns/search'
import { SPEND } from './nouns/spend'
import { CLOUD } from './nouns/cloud'
import { ARTIFACT } from './nouns/artifact'
import { ASK } from './nouns/ask'
import { ACTIVITY } from './nouns/activity'
import { FORUM } from './nouns/forum'
import { SLACK } from './nouns/slack'
import { APP } from './nouns/app'
import { RUNTIME } from './nouns/runtime'
import { BUSINESS_LAYER } from './nouns/businessLayer'
import { EXTRAS } from './nouns/extras'
import { HIVE_TOOL_SPECS } from './hiveTools'
import { FORUM_TOOL_SPECS } from './seatTools'

const ALL = [
  ...BUSINESS, ...AGENT, ...CHAT, ...TASK, ...PROJECT, ...WORKTREE, ...TERMINAL, ...WORKFLOW, ...MEMORY, ...KEYS,
  ...CONNECTION, ...BROWSER, ...SEARCH, ...SPEND, ...CLOUD, ...ARTIFACT, ...ASK, ...ACTIVITY, ...FORUM, ...SLACK, ...APP, ...RUNTIME,
  ...BUSINESS_LAYER,
  // §12.5: browser ops, open-url, artifact share, the iOS Simulator
  ...EXTRAS,
  // the hive server's tool families, as commands (hiveTools.ts)
  ...HIVE_TOOL_SPECS,
  // the principia-forum server's tools, as commands (seatTools.ts; the browser tools are the ops in EXTRAS)
  ...FORUM_TOOL_SPECS
]

export const COMMANDS: readonly CommandSpec[] = ALL

/** The nouns, in the order the CLI's help (and later the Mac sidebar) shows them. */
export const NOUNS = [
  'business', 'agent', 'chat', 'task', 'project', 'worktree', 'terminal', 'workflow', 'memory', 'keys', 'connection',
  'browser', 'search', 'spend', 'cloud', 'artifact', 'ask', 'approval', 'proposal', 'suggestion', 'activity', 'request',
  'forum', 'slack', 'sim', 'app', 'backup', 'serve', 'daemon', 'status', 'open-url', 'agent-context', 'watch', 'wait', 'skills', 'version',
  'login', 'logout'
] as const

/**
 * Channels that are the Mac window's own: pickers, drag and drop, clipboard, windows, pty attach, secret values, the
 * guided onboarding flow. Never in the CLI (§11 "U" rows). Out of scope for agents: Linear (except status).
 */
export const UI_ONLY = {
  'cmd:run': 'the window\'s door into dispatch (founder/ui): it runs commands, it is not one',
  'company:save': 'legacy save, superseded by company:update',
  'company:reorder': 'drag order in the sidebar',
  'company:logos': 'images for the window',
  'company:logoCandidates': 'image picker',
  'company:setLogo': 'image picker',
  'departments:reorder': 'drag order',
  'dashboards:sample': 'preview data for the install sheet',
  'onboarding:pickFolders': 'folder picker',
  'onboarding:inspectFolders': 'guided onboarding flow (the CLI path is business create)',
  'onboarding:scan': 'guided onboarding flow',
  'onboarding:fetchSite': 'guided onboarding flow',
  'onboarding:github': 'guided onboarding flow',
  'onboarding:pickCloneDir': 'folder picker',
  'onboarding:key': 'guided onboarding flow (key values stay in the window)',
  'onboarding:plan': 'guided onboarding flow',
  'onboarding:cancelPlan': 'guided onboarding flow',
  'onboarding:brief': 'guided onboarding flow',
  'onboarding:cancelBrief': 'guided onboarding flow',
  'onboarding:launch': 'guided onboarding flow',
  'onboarding:skipStep': 'guided onboarding flow',
  'onboarding:discard': 'guided onboarding flow',
  'onboarding:start': 'guided onboarding flow',
  'onboarding:startPreview': 'guided onboarding flow',
  'sessions:attach': 'renderer pty attach',
  'sessions:saveImage': 'pasted image',
  'tasks:openSession': 'opens a window',
  'tasks:proofPreview': 'image data URL for the window',
  'taskWork:openEditor': 'opens an editor window',
  'repos:pick': 'folder picker',
  'runs:openAsSession': 'opens a pane',
  'secrets:reveal': 'secret values never leave the window',
  'secrets:copy': 'secret values never leave the window',
  'secrets:parseEnv': 'secret values never leave the window',
  'secrets:pickEnvFile': 'file picker',
  'browser:bounds': 'the browser view\'s rectangle in the window',
  'browser:openShot': 'opens a screenshot in the window',
  'artifacts:thumbnail': 'image for the window',
  'artifacts:quickLook': 'Quick Look panel',
  'artifacts:open': 'opens in the Mac app',
  'artifacts:reveal': 'reveals in Finder',
  'artifacts:copyPath': 'clipboard',
  'artifacts:openDir': 'opens Finder',
  'activity:open': 'the window\'s token-activity subscription',
  'activity:close': 'the window\'s token-activity subscription',
  'app:markSeen': 'the window marks what it showed',
  'app:home': 'view composite (replaced by commands in the UI phase)',
  'app:canvas': 'view composite (replaced by commands in the UI phase)',
  'app:quit': 'quits the window',
  'app:showItemInFolder': 'reveals in Finder',
  'app:hideWindow': 'hides the window',
  'ui:contextMenu': 'native menu',
  'ui:confirm': 'native dialog',
  'ui:setEdited': 'window dot',
  'clipboard:writeText': 'clipboard',
  'chatCompany:open': 'opens a pane',
  'linear:checkKey': 'Linear is out of scope for agents (key values stay in the window)',
  'linear:preview': 'Linear is out of scope for agents',
  'linear:connect': 'Linear is out of scope for agents',
  'linear:sync': 'Linear is out of scope for agents',
  'linear:setAutosync': 'Linear is out of scope for agents',
  'linear:disconnect': 'Linear is out of scope for agents'
} as const satisfies Partial<Record<InvokeChannel, string>>
export type UiOnlyChannel = keyof typeof UI_ONLY

/**
 * The UI_ONLY channels that change data. No CLI command names them, yet §13.6 acceptance 3 says every window action
 * that changes data is in `activity list` as founder/ui: CommandLayer.ui() audits these under the channel's name.
 */
export const UI_ONLY_WRITES: ReadonlySet<UiOnlyChannel> = new Set<UiOnlyChannel>([
  'company:save',
  'company:reorder',
  'company:setLogo',
  'departments:reorder',
  'sessions:saveImage',
  'onboarding:launch',
  'onboarding:discard',
  'linear:connect',
  'linear:sync',
  'linear:setAutosync',
  'linear:disconnect'
])
export const isUiOnlyWrite = (channel: string): boolean => UI_ONLY_WRITES.has(channel as UiOnlyChannel)

// ---------- compile-time check: every channel is a command target or UI_ONLY ----------
type TargetOf<S> = S extends TypedSpec<infer T> ? T : never
type Covered = Extract<TargetOf<(typeof ALL)[number]>, InvokeChannel> | UiOnlyChannel
type _Unmapped = Exclude<InvokeChannel, Covered>
const _everyChannel: [_Unmapped] extends [never] ? true : _Unmapped = true
void _everyChannel
// and nothing is both
type _Both = Extract<TargetOf<(typeof ALL)[number]>, UiOnlyChannel>
const _notBoth: [_Both] extends [never] ? true : _Both = true
void _notBoth

// ---------- lookups ----------

export const pathKey = (path: readonly string[]): string => path.join(' ')

const BY_PATH = new Map<string, CommandSpec>(COMMANDS.map((c) => [pathKey(c.path), c]))
/** First (primary) command per channel. */
const BY_CHANNEL = new Map<InvokeChannel, CommandSpec>()
for (const c of COMMANDS) if ('channel' in c.target && !BY_CHANNEL.has(c.target.channel)) BY_CHANNEL.set(c.target.channel, c)

export function byPath(path: readonly string[] | string): CommandSpec | null {
  return BY_PATH.get(typeof path === 'string' ? path : pathKey(path)) ?? null
}
export function byChannel(channel: string): CommandSpec | null {
  return BY_CHANNEL.get(channel as InvokeChannel) ?? null
}
export function isUiOnly(channel: string): channel is UiOnlyChannel {
  return Object.prototype.hasOwnProperty.call(UI_ONLY, channel)
}
export const channelOf = (c: CommandSpec): InvokeChannel | null => ('channel' in c.target ? c.target.channel : null)
export const compositeOf = (c: CommandSpec): string | null => ('composite' in c.target ? c.target.composite : null)

/**
 * The longest command path at the start of argv: ['task','plan','show','p_1'] -> task plan show + ['p_1'].
 * Null when no command matches.
 */
export function matchArgv(argv: readonly string[]): { spec: CommandSpec; rest: string[] } | null {
  for (let n = Math.min(4, argv.length); n >= 1; n--) {
    const spec = BY_PATH.get(pathKey(argv.slice(0, n)))
    if (spec) return { spec, rest: argv.slice(n) }
  }
  return null
}

/** Paths closest to what was typed (unknown_command hints). */
export function closestPaths(typed: readonly string[] | string, max = 3): string[] {
  const t = typeof typed === 'string' ? typed : pathKey(typed)
  const score = (p: string): number => {
    if (p.startsWith(t)) return 0
    const [n] = t.split(' ')
    if (n && p.startsWith(`${n} `)) return 1 + levenshtein(p, t) / 100
    return 2 + levenshtein(p, t) / 100
  }
  return [...BY_PATH.keys()].sort((a, b) => score(a) - score(b)).slice(0, max)
}
function levenshtein(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!
    d[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cur = d[j]!
      d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = cur
    }
  }
  return d[b.length]!
}

/** §3: audiences a caller may reach. Mac window only for `ui`; the founder for `human`. */
export function audienceAllowed(spec: Pick<CommandSpec, 'audience'>, caller: Caller): boolean {
  if (spec.audience === 'ui') return caller.kind === 'founder' && caller.via === 'ui'
  if (spec.audience === 'human') return caller.kind === 'founder'
  return true
}

/** commandsHash input: sorted paths + their audience/risk (the hash itself is computed in main). */
export function commandsFingerprint(): string {
  return COMMANDS.map((c) => `${pathKey(c.path)}|${c.audience}|${c.scope}|${c.risk}|${(c.positional ?? []).join(',')}`)
    .sort()
    .join('\n')
}

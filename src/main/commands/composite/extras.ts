/**
 * CLI-FIRST.md §12.5 (the Extras phase): the browser ops (the principia-browser tools, run on the caller's own tabs),
 * `browser cookies clear`, `open-url`, `artifact share|shares|unshare` and `sim …`. Dispatch has checked audience,
 * scope and approvals already; these decide only what the caller's own tabs, business and files are.
 */
import fs from 'node:fs'
import path from 'node:path'
import { HiveError } from '../../../shared/errors'
import { BROWSER_SCOPE_RE, FOUNDER_SCOPE, paneScope, runScope, taskScope, type BrowserTool, type BrowserToolResult } from '../../../shared/browser'
import { PERSONAL_COMPANY_ID } from '../../../shared/company'
import type { Caller } from '../../../shared/commands/types'
import { callerCompany, callerLabel } from '../../../shared/commands/types'
import { pathKey } from '../../../shared/commands/registry'
import { CLOUD_LIMITS, SHARE_DEFAULT_S, SHARE_MAX_S, type ShareCreateRequest, type ShareCreated, type ShareView } from '../../../shared/cloud'
import type { Artifact } from '../../../shared/types'
import { KeyedRateLimit } from '../../remote/auth'
import type { Composite, CompositeCtx } from '../dispatch'
import { artifactPath, ownerFolder, type ArtifactSink } from '../../artifactSave'
import type { Simctl } from '../../sim/simctl'

export interface ExtrasHost {
  /** the company browser (null: not in this Principia) */
  browser(): {
    run(companyId: string, scope: string, agent: string, tool: BrowserTool, args: unknown, opts?: { founder?: boolean }): Promise<BrowserToolResult>
    clearCookies(companyId: string, filter: { url?: string; domain?: string }): Promise<number>
  } | null
  /** shell.openExternal on the founder's screen */
  openExternal(url: string): Promise<void>
  /** the founder's linked cloud (linked false: no cloud) */
  cloud(): {
    linked: boolean
    createShare(req: ShareCreateRequest): Promise<ShareCreated>
    listShares(companyId: string | null): Promise<ShareView[]>
    deleteShare(id: string): Promise<void>
  }
  /** an artifact row whose file is inside the artifacts folder and still there (guardedArtifact) */
  artifact(id: string): Artifact
  /** where command-made files go */
  artifacts: ArtifactSink
  /** xcrun simctl (null: not on this Mac's build) */
  sim(): Simctl | null
  /** shows the Simulator app (open -a Simulator) */
  showSimulator?(): Promise<void>
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const need = (v: unknown, what: string): string => {
  const s = str(v)
  if (!s) throw new HiveError('bad_request', `${what} is required`)
  return s
}

/** Agents open at most 3 links a minute on the founder's screen (per token). */
export const OPEN_URL_PER_MINUTE = 3

/** "7d", "24h", "90m", "3600" (seconds) -> seconds; default 7 days; 60 s .. 30 days. */
export function shareSeconds(v: unknown): number {
  if (v === undefined || v === null || v === '') return SHARE_DEFAULT_S
  const s = String(v).trim().toLowerCase()
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)?$/.exec(s)
  if (!m) throw new HiveError('bad_request', '--expires is a time like 1h, 24h, 7d (at most 30d)')
  const mult = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[(m[2] ?? 's') as 's']
  const secs = Math.round(Number(m[1]) * mult)
  if (secs < 60) throw new HiveError('bad_request', 'A share lasts at least a minute')
  if (secs > SHARE_MAX_S) throw new HiveError('bad_request', 'A share lasts at most 30 days')
  return secs
}

/**
 * The tabs a caller's browser op acts on: always its own (its chat, its task, its run). The founder picks with --scope
 * (default: the founder's own tabs).
 */
export function browserScopeOf(caller: Caller, args: Record<string, unknown>): string {
  if (caller.kind === 'founder') {
    const s = str(args.scope) ?? FOUNDER_SCOPE
    if (!BROWSER_SCOPE_RE.test(s)) throw new HiveError('bad_request', '--scope is founder, pane:<chat>, task:<task>, run:<run> or chat:<conversation>')
    return s
  }
  if (caller.kind === 'task') return taskScope(caller.taskId)
  const session = 'sessionId' in caller ? caller.sessionId : null
  if (session) return paneScope(session)
  const run = 'runId' in caller ? caller.runId : null
  if (run) return runScope(run)
  throw new HiveError('bad_request', 'This caller has no browser tabs of its own (no chat, task or run)')
}

/** The business a call acts in: --business (resolved by dispatch), else the caller's own; General's own is General. */
function businessOf(args: Record<string, unknown>, ctx: CompositeCtx): string {
  const id = str(args.companyId) ?? ctx.decision.companyId ?? callerCompany(ctx.caller) ?? (ctx.caller.kind === 'general' ? PERSONAL_COMPANY_ID : null)
  if (!id) throw new HiveError('bad_request', 'Which business? Name it with --business <name or id>')
  return id
}

function agentName(c: Caller): string {
  switch (c.kind) {
    case 'founder':
      return c.via === 'ui' ? 'You' : 'You (terminal)'
    case 'general':
      return 'General'
    case 'task':
      return 'Task agent'
    default:
      return 'Agent'
  }
}

/** command path -> the browser tool and the args it gets. */
function toolOf(key: string, a: Record<string, unknown>): { tool: BrowserTool; args: Record<string, unknown> } {
  const { scope: _s, companyId: _c, ...args } = a
  switch (key) {
    case 'browser cookies list':
      return { tool: 'browser_cookies', args: { ...args, action: 'list' } }
    case 'browser cookies set':
      return { tool: 'browser_cookies', args: { ...args, action: 'set' } }
    case 'browser upload':
      return { tool: 'browser_upload', args: { ...args, files: Array.isArray(args.files) ? args.files : typeof args.files === 'string' ? [args.files] : args.files } }
    case 'browser select':
      return { tool: 'browser_select', args: { ...args, values: Array.isArray(args.values) ? args.values : typeof args.values === 'string' ? [args.values] : args.values } }
    default: {
      const verb = key.split(' ').slice(1).join('_')
      return { tool: `browser_${verb}` as BrowserTool, args }
    }
  }
}

/** A tool result as a command result: the data (or the text), images dropped (their file is named in the text). */
function asResult(r: BrowserToolResult): Record<string, unknown> {
  const text = r.content.filter((c): c is { type: 'text'; text: string } => c.type === 'text').map((c) => c.text).join('\n')
  if (r.isError) throw new HiveError('bad_request', text || 'The browser could not do that')
  return { ...(r.data ?? {}), text }
}

export function makeExtrasComposites(get: () => ExtrasHost | null, now: () => number = Date.now): Record<string, Composite> {
  const host = (): ExtrasHost => {
    const h = get()
    if (!h) throw new HiveError('not_implemented', 'This is not available in this Principia')
    return h
  }
  const browser = (): NonNullable<ReturnType<ExtrasHost['browser']>> => {
    const b = host().browser()
    if (!b) throw new HiveError('not_implemented', 'The company browser is not available in this Principia')
    return b
  }
  const sim = (): Simctl => {
    const s = host().sim()
    if (!s) throw new HiveError('xcode_missing', 'The iOS Simulator is not available in this Principia')
    return s
  }
  const linkedCloud = (): ReturnType<ExtrasHost['cloud']> => {
    const c = host().cloud()
    if (!c.linked) throw new HiveError('cloud_not_linked', 'Sharing needs this Mac linked to your cloud (Settings → Cloud). Nothing was shared.')
    return c
  }
  const openRate = new KeyedRateLimit(OPEN_URL_PER_MINUTE, 60_000, now)
  /** where a sim screenshot or recording goes: the caller's chat or run folder in that business, else the business's */
  const simFile = (companyId: string, caller: Caller, name: string): string => {
    const h = host()
    const folder = ownerFolder(h.artifacts, companyId, { sessionId: 'sessionId' in caller ? (caller.sessionId ?? null) : null, runId: 'runId' in caller ? (caller.runId ?? null) : null })
    return artifactPath(h.artifacts, { folder, sub: 'simulator', name })
  }
  const index = (companyId: string, file: string): string | null => host().artifacts.index(file, companyId)?.id ?? null
  const stamp = (): string => new Date(now()).toISOString().replace(/[:.]/g, '-')

  const shareSize = (a: Artifact): number => {
    let size: number
    try {
      size = fs.statSync(a.path).size
    } catch {
      throw new HiveError('not_found', 'The file no longer exists')
    }
    if (size > CLOUD_LIMITS.shareFileBytes) throw new HiveError('bad_request', `${a.name} is ${Math.round(size / 1024 / 1024)} MB; a shared file is at most ${Math.round(CLOUD_LIMITS.shareFileBytes / 1024 / 1024)} MB`)
    if (!size) throw new HiveError('bad_request', `${a.name} is empty`)
    return size
  }

  return {
    'browser.op': async (args, ctx) => {
      const key = pathKey(ctx.spec.path)
      const companyId = businessOf(args, ctx)
      // a browser grant's own tabs (a conversation run's chat tabs) when its server called; else the caller's own
      const scope = ctx.caller.kind !== 'founder' && ctx.bound?.browserScope ? ctx.bound.browserScope : browserScopeOf(ctx.caller, args)
      const { tool, args: toolArgs } = toolOf(key, args)
      // §14: secret values never leave the window. A cookie's value is a sign-in: it is shown in the Mac window only,
      // never to a terminal (a paired token is a file any process of the founder can read), the phone or an agent
      const window = ctx.caller.kind === 'founder' && ctx.caller.via === 'ui'
      if (key === 'browser cookies list' && args.values === true && !window) throw new HiveError('forbidden', 'Cookie values are shown in the Mac window only (a cookie is a sign-in); this answer has names, domains and sizes without --values')
      const r = await browser().run(companyId, scope, agentName(ctx.caller), tool, toolArgs, { founder: window })
      // the principia-browser server hands the tool's own answer on (its image blocks too)
      ctx.raw?.(r)
      return asResult(r)
    },
    'browser.cookies.clear': async (args, ctx) => {
      const companyId = businessOf(args, ctx)
      const url = str(args.url)
      if (url && !/^https?:\/\//i.test(url)) throw new HiveError('bad_request', '--url is an http(s) url')
      const removed = await browser().clearCookies(companyId, { ...(url ? { url } : {}), ...(str(args.domain) ? { domain: str(args.domain) } : {}) })
      return { removed, business: companyId }
    },

    'open-url': async (args, ctx) => {
      const raw = need(args.url, 'url')
      let u: URL
      try {
        u = new URL(raw)
      } catch {
        throw new HiveError('bad_request', 'That is not a URL')
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HiveError('forbidden', `Only http:// and https:// links are opened on the founder's screen (not ${u.protocol})`)
      if (ctx.caller.kind !== 'founder' && !openRate.take(ctx.token?.id ?? callerLabel(ctx.caller))) {
        throw new HiveError('rate_limited', `At most ${OPEN_URL_PER_MINUTE} links a minute on the founder's screen; try again in a minute`)
      }
      await host().openExternal(u.href)
      return { opened: u.href }
    },

    // §12.5: fails before the approval card when there is no cloud to share through (dispatch runs it first)
    'artifact.share:precheck': (args) => {
      linkedCloud()
      shareSeconds(args.expires)
      shareSize(host().artifact(need(args.id, 'id')))
      return null
    },
    'artifact.share': async (args) => {
      const a = host().artifact(need(args.id, 'id'))
      const cloud = linkedCloud()
      const expiresInS = shareSeconds(args.expires)
      shareSize(a)
      const data = fs.readFileSync(a.path)
      const created = await cloud.createShare({ companyId: a.companyId ?? PERSONAL_COMPANY_ID, artifactId: a.id, name: a.name, mime: a.mime || 'application/octet-stream', dataBase64: data.toString('base64'), expiresInS })
      return { ...created, artifact: { id: a.id, name: a.name } }
    },
    'artifact.shares': async (args, ctx) => {
      const c = host().cloud()
      if (!c.linked) return []
      const company = str(args.companyId) ?? ctx.decision.companyId ?? callerCompany(ctx.caller) ?? null
      return c.listShares(company)
    },
    'artifact.unshare': async (args, ctx) => {
      const id = need(args.id, 'id')
      const c = linkedCloud()
      const company = str(args.companyId) ?? ctx.decision.companyId ?? callerCompany(ctx.caller) ?? null
      // a business caller removes only its own business's links (another's reads as not found)
      const mine = await c.listShares(ctx.caller.kind === 'founder' || ctx.caller.kind === 'general' ? company : callerCompany(ctx.caller))
      if (!mine.some((s) => s.id === id)) throw new HiveError('not_found', 'No such share')
      await c.deleteShare(id)
      return { removed: id }
    },

    'sim.list': async (args) => ({ devices: await sim().list({ booted: args.booted === true }) }),
    'sim.boot': async (args) => {
      const d = await sim().boot(need(args.device, 'device'))
      if (args.open !== false) await host().showSimulator?.().catch(() => undefined)
      return { booted: d }
    },
    'sim.shutdown': async (args) => sim().shutdown(need(args.device, 'device')),
    'sim.install': async (args) => sim().install(str(args.device) ?? null, need(args.app, 'app')),
    'sim.launch': async (args) => {
      const extra = Array.isArray(args.args) ? args.args.map(String) : []
      return sim().launch(str(args.device) ?? null, need(args.bundleId, 'bundleId'), extra)
    },
    'sim.openUrl': async (args) => sim().openUrl(str(args.device) ?? null, need(args.url, 'url')),
    'sim.screenshot': async (args, ctx) => {
      const companyId = businessOf(args, ctx)
      const base = str(args.name) ?? `simulator-${stamp()}`
      const file = simFile(companyId, ctx.caller, /\.png$/i.test(base) ? base : `${base}.png`)
      try {
        const r = await sim().screenshot(str(args.device) ?? null, file)
        return { udid: r.udid, path: file, artifactId: index(companyId, file), bytes: fs.statSync(file).size }
      } catch (e) {
        fs.rmSync(file, { force: true })
        throw e
      }
    },
    'sim.record.start': async (args, ctx) => {
      const companyId = businessOf(args, ctx)
      const base = str(args.name) ?? `simulator-${stamp()}`
      const file = simFile(companyId, ctx.caller, /\.(mp4|mov)$/i.test(base) ? base : `${base}.mp4`)
      const r = await sim().recordStart(str(args.device) ?? null, file, companyId, (done) => void index(companyId, done.file))
      return { recording: true, udid: r.udid, path: r.file, maxSeconds: r.maxSeconds, stop: 'principia sim record stop' }
    },
    'sim.record.stop': async (args, ctx) => {
      const companyId = businessOf(args, ctx)
      const r = await sim().recordStop(str(args.device) ?? null, companyId)
      return { udid: r.udid, path: r.file, seconds: r.seconds, artifactId: index(companyId, r.file), name: path.basename(r.file) }
    },
    'sim.logs': async (args) => sim().logs(str(args.device) ?? null, { last: str(args.last), process: str(args.process), predicate: str(args.predicate) })
  }
}

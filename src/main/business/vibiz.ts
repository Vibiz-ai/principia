/**
 * CLI-FIRST.md §12.1: a business linked to its thelastapi (vibiz) projects. `business show` reads each linked project's
 * live site, payments and inbox by running the vibiz CLI's own READ-ONLY commands (the fixed allowlist below), with the
 * business's own VIBIZ_API_KEY, in an empty folder (so no vibiz.json is picked up), 10 s each, cached 60 s. A failure is
 * that project's `error` and never blocks the rest. Principia orchestrates; it never re-implements a vibiz command, and
 * never runs one that writes: agents that need vibiz work run `vibiz` themselves with their business's key.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HiveError } from '../../shared/errors'
import type { DB } from '../db'

/**
 * The ONLY vibiz commands Principia runs, exactly as written (no argument is ever added from a request). Each is a read:
 * `status` (the project, its resources, its last deployments), `payments --json` (balance and the next step; the noun
 * `payments` alone never moves money), `email mailboxes --json` (mailboxes and unread counts). A test greps these for
 * write verbs.
 */
export const VIBIZ_READS = {
  site: ['status'],
  payments: ['payments', '--json'],
  inbox: ['email', 'mailboxes', '--json']
} as const satisfies Record<string, readonly string[]>
export type VibizPart = keyof typeof VIBIZ_READS

/** Words a vibiz command that writes would carry; none may appear as a token of the allowlist (vibiz.test.ts). */
export const VIBIZ_WRITE_VERBS = [
  'create', 'delete', 'remove', 'rm', 'send', 'reply', 'deploy', 'promote', 'rollback', 'pay', 'withdraw', 'refund',
  'checkout', 'set', 'unset', 'add', 'update', 'rename', 'init', 'buy', 'connect', 'disconnect', 'use', 'apply',
  'forward', 'unforward', 'mark', 'import', 'push', 'rotate', 'revoke', 'login', 'logout', 'signup', 'simulate',
  'broadcast', 'invite', 'feedback', 'share', 'pull', 'run', 'webhook', 'enable', 'disable', 'boost', 'pause', 'resume'
] as const

export const VIBIZ_KEY = 'VIBIZ_API_KEY'
export const VIBIZ_TIMEOUT_MS = 10_000
export const VIBIZ_CACHE_MS = 60_000
/** a vibiz project slug (or id): letters, digits, - and _ */
export const VIBIZ_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/i

export interface VibizLink {
  companyId: string
  slug: string
  addedAt: string
  addedBy: string
}

export interface VibizProjectView {
  slug: string
  site: { name: string | null; url: string | null; resources: { type: string; status: string }[]; live: string | null } | null
  payments: unknown
  inbox: unknown
  /** what could not be read (each part on its own); null = all of it came back */
  error: string | null
  /** when this was read (cached up to 60 s) */
  readAt: string
}

export type VibizExec = (argv: readonly string[], o: { env: Record<string, string>; cwd: string; timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr: string }>

// ---------- links (cmd_links) ----------

export class VibizLinks {
  constructor(private readonly db: DB) {}
  list(companyId: string): VibizLink[] {
    return (this.db.prepare("SELECT company_id AS companyId, ref AS slug, added_at AS addedAt, added_by AS addedBy FROM cmd_links WHERE company_id = ? AND kind = 'vibiz' ORDER BY added_at, ref").all(companyId) as VibizLink[])
  }
  add(companyId: string, slug: string, by: string, now = new Date()): { link: VibizLink; added: boolean } {
    const s = normalizeSlug(slug)
    const n = this.db.prepare("INSERT OR IGNORE INTO cmd_links(company_id, kind, ref, added_at, added_by) VALUES (?, 'vibiz', ?, ?, ?)").run(companyId, s, now.toISOString(), by).changes
    const link = this.list(companyId).find((l) => l.slug === s)!
    return { link, added: n > 0 }
  }
  remove(companyId: string, slug: string): boolean {
    return this.db.prepare("DELETE FROM cmd_links WHERE company_id = ? AND kind = 'vibiz' AND ref = ?").run(companyId, normalizeSlug(slug)).changes > 0
  }
}

export function normalizeSlug(slug: unknown): string {
  const s = typeof slug === 'string' ? slug.trim().toLowerCase() : ''
  if (!VIBIZ_SLUG_RE.test(s)) throw new HiveError('bad_request', 'A thelastapi project is named by its slug (letters, digits, - and _), e.g. acme-shop')
  return s
}

// ---------- reading a project ----------

/** `vibiz status` text -> name, url, resources and the live deployment line. */
export function parseStatus(text: string): VibizProjectView['site'] {
  const lines = text.split('\n').map((l) => l.replace(/\s+$/, ''))
  const head = lines.find((l) => l.trim())
  const nameM = head ? /^(.*?)\s+\(([^)]+)\)\s*$/.exec(head.trim()) : null
  const url = lines.map((l) => /^\s+(https?:\/\/\S+)\s*$/.exec(l)?.[1]).find(Boolean) ?? null
  const resources: { type: string; status: string }[] = []
  let live: string | null = null
  let inDeployments = false
  for (const l of lines) {
    if (/^\s*deployments\s*$/.test(l)) {
      inDeployments = true
      continue
    }
    if (inDeployments) {
      if (l.includes('← live')) live = l.replace('← live', '').trim().replace(/^\S+\s+/, '').replace(/\s+/g, ' ').slice(0, 300)
      continue
    }
    const r = /^\s+\S+\s+([a-z_]+)\s+([a-z_]+)\b/.exec(l)
    if (r && !l.includes('://')) resources.push({ type: r[1]!, status: r[2]! })
  }
  return { name: nameM ? nameM[1]!.trim() : (head?.trim() ?? null), url, resources, live }
}

function parseJson(text: string): unknown {
  const t = text.trim()
  if (!t) return null
  try {
    return JSON.parse(t)
  } catch {
    // a JSON answer after a notice line: take from the first { or [
    const i = t.search(/[[{]/)
    if (i > 0) {
      try {
        return JSON.parse(t.slice(i))
      } catch {
        /* not JSON */
      }
    }
    throw new Error('vibiz did not answer JSON')
  }
}

/** Long or secret-looking strings never come back from a read (a mailbox's own fields are names and counts). */
function trimValue(v: unknown, depth = 0): unknown {
  if (depth > 6) return null
  if (typeof v === 'string') return /^(vz_|sk_|pk_|rk_|whsec_)/.test(v) ? '[hidden]' : v.length > 500 ? `${v.slice(0, 500)}…` : v
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => trimValue(x, depth + 1))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 80)) out[k] = /secret|token|password|key$/i.test(k) ? '[hidden]' : trimValue(x, depth + 1)
    return out
  }
  return v
}

export interface VibizReaderDeps {
  exec: VibizExec
  /** the business's own VIBIZ_API_KEY (its keys, over the shared one); null = none */
  keyOf(companyId: string): string | null
  /** the vibiz binary (default `vibiz` on the login PATH) */
  bin?: string
  /** the login-shell env (PATH, HOME): no secrets */
  baseEnv?(): Record<string, string>
  now?(): number
  /** where the empty working folder lives (default the OS temp dir) */
  tmpDir?: string
}

export class VibizReader {
  private cache = new Map<string, { at: number; view: VibizProjectView }>()
  private inflight = new Map<string, Promise<VibizProjectView>>()
  private readonly now: () => number
  private cwd: string | null = null
  constructor(private readonly d: VibizReaderDeps) {
    this.now = d.now ?? Date.now
  }

  /** An empty folder no vibiz.json can be found above (the project is named by VIBIZ_PROJECT only). */
  private workDir(): string {
    if (this.cwd && fs.existsSync(this.cwd)) return this.cwd
    this.cwd = fs.mkdtempSync(path.join(this.d.tmpDir ?? os.tmpdir(), 'principia-vibiz-'))
    return this.cwd
  }

  async read(companyId: string, slug: string): Promise<VibizProjectView> {
    const key = `${companyId}\u0000${slug}`
    const hit = this.cache.get(key)
    if (hit && this.now() - hit.at < VIBIZ_CACHE_MS) return hit.view
    const running = this.inflight.get(key)
    if (running) return running
    const p = this.readNow(companyId, slug).finally(() => this.inflight.delete(key))
    this.inflight.set(key, p)
    const view = await p
    this.cache.set(key, { at: this.now(), view })
    return view
  }

  private async readNow(companyId: string, slug: string): Promise<VibizProjectView> {
    const at = new Date(this.now()).toISOString()
    const apiKey = this.d.keyOf(companyId)
    if (!apiKey) return { slug, site: null, payments: null, inbox: null, error: `This business has no ${VIBIZ_KEY} in its keys (or the shared ones)`, readAt: at }
    const base = this.d.baseEnv?.() ?? { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.homedir() }
    // only what vibiz needs: the PATH and HOME to start, the key and the project; never the rest of the vault
    const env: Record<string, string> = { PATH: base.PATH ?? '/usr/bin:/bin', HOME: base.HOME ?? os.homedir(), [VIBIZ_KEY]: apiKey, VIBIZ_PROJECT: slug, NO_COLOR: '1', CI: '1' }
    if (base.LANG) env.LANG = base.LANG
    const cwd = this.workDir()
    const errors: string[] = []
    const run = async (part: VibizPart): Promise<string | null> => {
      try {
        const r = await this.d.exec([this.d.bin ?? 'vibiz', ...VIBIZ_READS[part]], { env, cwd, timeoutMs: VIBIZ_TIMEOUT_MS })
        if (r.code !== 0) {
          errors.push(`${part}: ${redactKey((r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300), apiKey) || `vibiz exited ${r.code}`}`)
          return null
        }
        return r.stdout
      } catch (e) {
        errors.push(`${part}: ${redactKey(e instanceof Error ? e.message : String(e), apiKey).slice(0, 300)}`)
        return null
      }
    }
    const [site, payments, inbox] = await Promise.all([run('site'), run('payments'), run('inbox')])
    const json = (part: VibizPart, s: string | null): unknown => {
      if (s === null) return null
      try {
        return trimValue(parseJson(s))
      } catch (e) {
        errors.push(`${part}: ${e instanceof Error ? e.message : String(e)}`)
        return null
      }
    }
    return {
      slug,
      site: site === null ? null : parseStatus(redactKey(site, apiKey)),
      payments: json('payments', payments),
      inbox: json('inbox', inbox),
      error: errors.length ? errors.join('; ') : null,
      readAt: at
    }
  }

  forget(companyId: string, slug?: string): void {
    for (const k of [...this.cache.keys()]) if (k.startsWith(`${companyId}\u0000`) && (!slug || k === `${companyId}\u0000${slug}`)) this.cache.delete(k)
  }
}

function redactKey(s: string, key: string): string {
  return key ? s.split(key).join('[VIBIZ_API_KEY]') : s
}

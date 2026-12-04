/**
 * CLI-FIRST.md §12 (the Business phase): `business show` (a business in full, with its thelastapi projects live),
 * `business link|unlink vibiz`, `business login|logout <claude|codex>`, the people list, the founder's paired terminals
 * (`app cli-devices …`, `logout`) and `app cli install|uninstall`. Dispatch has checked audience and scope already.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HiveError } from '../../../shared/errors'
import { callerCompany, callerLabel } from '../../../shared/commands/types'
import { TERMINAL_TRUST_MAX_MIN } from '../../../shared/commands/presence'
import type { Composite, CompositeCtx } from '../dispatch'
import type { VibizLinks, VibizProjectView, VibizReader } from '../../business/vibiz'
import { normalizeSlug } from '../../business/vibiz'
import type { BusinessLogins, LoginState } from '../../business/logins'
import { isLoginProvider } from '../../business/logins'
import type { People } from '../people'
import type { Tokens } from '../tokens'
import type { Pairing } from '../pairing'

export interface BusinessHost {
  /** a business's profile (null: none, or archived for good) */
  passport(id: string): { id: string; name: string; mission: string; audience: string; products: string; goals: string; pausedAt: string | null; archivedAt: string | null; autopilot: boolean } | null
  projects(id: string): Promise<{ id: string; name: string }[]> | { id: string; name: string }[]
  agents(id: string): Promise<{ id: string; name: string; kind: string; paused: boolean }[]> | { id: string; name: string; kind: string; paused: boolean }[]
  links: VibizLinks
  vibiz: VibizReader
  logins: BusinessLogins | null
}

export interface CliDevicesHost {
  tokens: Tokens
  pairing: Pairing | null
  /** the `principia` this install links to (Contents/Resources/bin/principia, or the dev launcher) */
  cliTarget(): string | null
  home?: string
  /** the founder's login-shell PATH (is the link's folder on it) */
  pathEnv?(): string
}

/** A link Principia made: to a Principia launcher (an app's Contents/Resources/bin/principia, a build's run/bin/principia). */
export function isOwnLauncherLink(target: string): boolean {
  const t = path.normalize(target)
  return path.basename(t) === 'principia' && (/\/Contents\/Resources\/bin\/principia$/.test(t) || /\/run\/bin\/principia$/.test(t))
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** The business a command is about: --business (resolved by dispatch), else the caller's own. */
function businessOf(args: Record<string, unknown>, ctx: CompositeCtx): string {
  const id = str(args.companyId) ?? ctx.decision.companyId ?? callerCompany(ctx.caller)
  if (!id) throw new HiveError('bad_request', 'Which business? Name it with --business <name or id>')
  return id
}

async function soft<T>(fn: () => Promise<T[]> | T[]): Promise<T[]> {
  try {
    return await fn()
  } catch {
    return []
  }
}

function oneLine(s: string, max = 240): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

export function makeBusinessComposites(get: () => BusinessHost | null, devices: () => CliDevicesHost | null, people: () => People | null): Record<string, Composite> {
  const host = (): BusinessHost => {
    const h = get()
    if (!h) throw new HiveError('not_implemented', 'The business layer is not available in this Principia')
    return h
  }
  const dev = (): CliDevicesHost => {
    const d = devices()
    if (!d) throw new HiveError('not_implemented', 'Paired terminals are not available in this Principia')
    return d
  }
  const login = (h: BusinessHost): BusinessLogins => {
    if (!h.logins) throw new HiveError('not_implemented', 'Business logins are not available in this Principia')
    return h.logins
  }
  const provider = (v: unknown): 'claude' | 'codex' => {
    if (!isLoginProvider(v)) throw new HiveError('bad_request', 'Which sign-in: claude or codex')
    return v
  }
  const linkDir = (args: Record<string, unknown>, d: CliDevicesHost): string => {
    const dir = str(args.dir) ?? path.join(d.home ?? os.homedir(), '.local', 'bin')
    if (!path.isAbsolute(dir)) throw new HiveError('bad_request', '--dir must be an absolute folder')
    return dir
  }

  return {
    'business.show': async (args, ctx) => {
      const h = host()
      const id = businessOf(args, ctx)
      const p = h.passport(id)
      if (!p) throw new HiveError('not_found', 'Not found')
      const links = h.links.list(id)
      if (args.fresh === true) h.vibiz.forget(id)
      const vibiz: VibizProjectView[] = await Promise.all(
        links.map((l) =>
          h.vibiz.read(id, l.slug).catch((e: unknown) => ({ slug: l.slug, site: null, payments: null, inbox: null, error: e instanceof Error ? e.message : String(e), readAt: new Date().toISOString() }))
        )
      )
      let logins: LoginState[] = []
      try {
        logins = h.logins ? h.logins.state(id) : []
      } catch {
        logins = []
      }
      return {
        id: p.id,
        name: p.name,
        about: { mission: oneLine(p.mission), audience: oneLine(p.audience), products: oneLine(p.products), goals: oneLine(p.goals) },
        paused: !!p.pausedAt,
        archived: !!p.archivedAt,
        autopilot: p.autopilot,
        // a part that cannot be read (agents with Departments off) is empty, never the whole answer's failure
        projects: await soft(() => h.projects(id)),
        agents: await soft(() => h.agents(id)),
        // which sign-in each provider uses for this business: its own, or the system one (never a credential)
        logins: logins.map((l) => ({ provider: l.provider, uses: l.uses })),
        vibiz
      }
    },
    'business.link.vibiz': (args, ctx) => {
      const h = host()
      const id = businessOf(args, ctx)
      if (!h.passport(id)) throw new HiveError('not_found', 'Not found')
      const r = h.links.add(id, normalizeSlug(args.slug), callerLabel(ctx.caller))
      h.vibiz.forget(id)
      return { ...r.link, added: r.added, next: `principia business show --business ${id}` }
    },
    'business.unlink.vibiz': (args, ctx) => {
      const h = host()
      const id = businessOf(args, ctx)
      const slug = normalizeSlug(args.slug)
      const removed = h.links.remove(id, slug)
      if (!removed) throw new HiveError('not_found', `${slug} is not linked to this business`)
      h.vibiz.forget(id, slug)
      return { companyId: id, slug, removed }
    },
    'business.login': (args, ctx) => {
      const h = host()
      const id = businessOf(args, ctx)
      if (!h.passport(id)) throw new HiveError('not_found', 'Not found')
      const p = provider(args.provider)
      const r = login(h).prepare(id, p)
      return {
        companyId: id,
        provider: p,
        dir: r.dir,
        env: r.env,
        argv: r.argv,
        shared: r.shared,
        alreadySignedIn: r.alreadySignedIn,
        run: args.run !== false,
        next: `${Object.entries(r.env).map(([k, v]) => `${k}='${v}'`).join(' ')} ${r.argv.join(' ')}`
      }
    },
    'business.logout': (args, ctx) => {
      const h = host()
      const id = businessOf(args, ctx)
      if (!h.passport(id)) throw new HiveError('not_found', 'Not found')
      return { companyId: id, ...login(h).remove(id, provider(args.provider)) }
    },
    'people.list': () => {
      const p = people()
      return { items: p ? p.list() : [{ id: 'founder', name: 'Founder', role: 'founder', companyIds: null, createdAt: '1970-01-01T00:00:00.000Z' }] }
    },
    'cliDevices.list': () => ({ items: dev().tokens.devices() }),
    'cliDevices.pending': () => ({ items: dev().pairing?.pending() ?? [] }),
    'cliDevices.approve': (args, ctx) => {
      const d = dev()
      if (!d.pairing) throw new HiveError('not_implemented', 'Pairing is not available in this Principia')
      const id = str(args.id)
      if (!id) throw new HiveError('bad_request', 'Which request? principia app cli-devices pending')
      return d.pairing.approve(id, str(args.code), callerLabel(ctx.caller))
    },
    'cliDevices.deny': (args, ctx) => {
      const d = dev()
      if (!d.pairing) throw new HiveError('not_implemented', 'Pairing is not available in this Principia')
      const id = str(args.id)
      if (!id) throw new HiveError('bad_request', 'Which request? principia app cli-devices pending')
      return d.pairing.deny(id, callerLabel(ctx.caller))
    },
    'cliDevices.revoke': (args, ctx) => {
      const id = str(args.id)
      if (!id) throw new HiveError('bad_request', 'Which terminal? principia app cli-devices list')
      if (!dev().tokens.revokeDevice(id)) throw new HiveError('not_found', `No paired terminal ${id}`)
      ctx.layer.untrustTerminal(id)
      return { id, revoked: true }
    },
    // §3.3: only ever from the card the founder tapped (dispatch asks for every paired terminal's write)
    'cliDevices.trust': (args, ctx) => {
      if (ctx.caller.kind !== 'founder' || ctx.caller.via !== 'cli' || !ctx.tokenId) throw new HiveError('bad_request', 'Only a terminal paired with principia login can be trusted')
      if (!ctx.approvalId) throw new HiveError('forbidden', 'Trusting a terminal is confirmed on the Mac or the phone')
      const m = typeof args.minutes === 'number' ? args.minutes : Number(args.minutes)
      if (!Number.isFinite(m) || m < 1 || m > TERMINAL_TRUST_MAX_MIN) throw new HiveError('bad_request', `--minutes is 1 to ${TERMINAL_TRUST_MAX_MIN}`)
      const until = ctx.layer.trustTerminal(ctx.tokenId, m)
      return { id: ctx.tokenId, trustedUntil: new Date(until).toISOString() }
    },
    'cliDevices.untrust': (_args, ctx) => {
      if (!ctx.tokenId) throw new HiveError('bad_request', 'This is not a paired terminal')
      return { id: ctx.tokenId, ended: ctx.layer.untrustTerminal(ctx.tokenId) }
    },
    'cli.logout': (_args, ctx) => {
      const t = ctx.token
      if (!t || t.ownerId) throw new HiveError('bad_request', 'This is not a paired terminal (logout signs out a terminal paired with principia login)')
      const d = dev()
      if (!d.tokens.revokeDevice(t.id)) d.tokens.revoke(t.id)
      ctx.layer.untrustTerminal(t.id)
      return { id: t.id, revoked: true }
    },
    'cli.install': (args) => {
      const d = dev()
      const target = d.cliTarget()
      if (!target || !fs.existsSync(target)) throw new HiveError('not_implemented', 'This Principia has no principia command to link (a dev build without the launcher)')
      const dir = linkDir(args, d)
      const link = path.join(dir, 'principia')
      fs.mkdirSync(dir, { recursive: true })
      let current: string | null = null
      try {
        current = fs.readlinkSync(link)
      } catch {
        current = null
      }
      if (current === null && fs.existsSync(link)) throw new HiveError('conflict', `${link} exists and is not a link Principia made; move it away first`)
      // a link to another program (or to a principia that is not a Principia launcher) is someone else's: left alone
      if (current !== null && current !== target && !isOwnLauncherLink(current)) throw new HiveError('conflict', `${link} is a link to ${current}, not one Principia made; move it away first`)
      if (current !== target) {
        if (current !== null) fs.unlinkSync(link)
        fs.symlinkSync(target, link)
      }
      const onPath = (d.pathEnv?.() ?? process.env.PATH ?? '').split(':').some((p) => path.resolve(p) === path.resolve(dir))
      return { link, target, changed: current !== target, onPath, ...(onPath ? {} : { hint: `${dir} is not on your PATH: add  export PATH="${dir}:$PATH"  to your shell profile` }) }
    },
    'cli.uninstall': (args) => {
      const d = dev()
      const link = path.join(linkDir(args, d), 'principia')
      let current: string | null = null
      try {
        current = fs.readlinkSync(link)
      } catch {
        current = null
      }
      if (current === null) return { link, removed: false }
      // only a link to a principia launcher is ours to remove
      if (!isOwnLauncherLink(current)) throw new HiveError('conflict', `${link} points somewhere else; leaving it`)
      fs.unlinkSync(link)
      return { link, removed: true }
    }
  }
}

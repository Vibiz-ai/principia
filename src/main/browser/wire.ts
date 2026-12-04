/**
 * BROWSER.md: the company browser inside Principia's main process. Builds the host (views, sessions, debugger) and the
 * service (tokens, 127.0.0.1 endpoint, MCP spec), and registers the browser:* IPC handlers.
 */
import { dialog, shell } from 'electron'
import type { Hive } from '../hive'
import { emit, handle } from '../ipc'
import { log } from '../log'
import { HiveError } from '../../shared/errors'
import { addressToUrl, type BrowserState } from '../../shared/browser'
import { BrowserError } from './driver'
import { BrowserHost } from './host'
import { scopeLabel } from './scopes'
import { BrowserService, bridgeScriptPath } from './service'
import fs from 'node:fs'
import { ownerFolder, ownerOfScope, saveArtifact, uploadRefusal } from '../artifactSave'
import { PERSONAL_COMPANY_ID } from '../../shared/company'
import { isInside, safeRealpath } from '../pathGuard'

export interface BrowserWiring {
  host: BrowserHost
  service: BrowserService
}

const originOf = (u: string | null | undefined): string | null => {
  if (!u) return null
  try {
    const x = new URL(u)
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.origin : null
  } catch {
    return null
  }
}

export function createBrowser(h: Hive, o: { mainDir: string }): BrowserWiring {
  let service: BrowserService | null = null
  const host = new BrowserHost({
    window: () => h.windows?.get() ?? null,
    workspaceDir: (companyId) => h.company.workspaceDir(companyId),
    // Principia's own pages and servers stay out of reach of the company browser
    blockedOrigins: () =>
      [originOf(process.env.ELECTRON_RENDERER_URL), service?.url ?? null, originOf(h.forum?.http?.url), originOf(h.remote?.state().localUrl ?? null)].filter((x): x is string => !!x),
    emit: (s) => emit('browser:changed', s),
    confirm: async (message, detail) => {
      const win = h.windows?.get()
      const opts = { type: 'warning' as const, message, detail, buttons: ['Download', 'Cancel'], defaultId: 1, cancelId: 1 }
      const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
      return r.response === 0
    },
    log,
    // CLI-FIRST.md §12.5: PDFs and downloads land in the business's artifacts
    saveArtifact: (companyId, scope, name, data) => {
      const sink = artifactSink(h)
      return saveArtifact(sink, { companyId, folder: ownerFolder(sink, companyId, ownerOfScope(scope)), sub: 'browser', name, data })
    },
    uploadRefusal: (companyId, file) => uploadRefusal(file, uploadRoots(h, companyId), (real) => {
      // a file in the artifacts folder must be one of this business's artifacts
      if (!isInside(real, safeRealpath(h.paths.artifactsRoot))) return true
      const a = h.store.getArtifactByPath(real) ?? h.store.getArtifactByPath(file)
      return !!a && (a.companyId ?? PERSONAL_COMPANY_ID) === companyId
    })
  })
  const bridge = bridgeScriptPath(o.mainDir)
  service = new BrowserService({
    backend: host,
    bridgeScript: fs.existsSync(bridge) ? bridge : null,
    log
  })
  void service.start().catch((e) => log.error('browser endpoint failed', { error: String(e) }))
  return { host, service }
}

export function registerBrowserHandlers(h: Hive): void {
  const host = (): BrowserHost => {
    if (!h.browser) throw new HiveError('internal', 'The company browser is not available in this Principia')
    return h.browser.host
  }
  const company = (id: string): string => {
    // only a company this Principia has
    if (!companyExists(h, id)) throw new HiveError('not_found', 'No such company')
    return id
  }
  const wrap = async (f: () => Promise<unknown> | unknown, companyId: string, scope: string): Promise<BrowserState> => {
    try {
      await f()
    } catch (e) {
      if (e instanceof BrowserError) throw new HiveError('bad_request', e.message)
      throw e
    }
    return host().state(companyId, scope)
  }
  // every call names the chat or task on screen (its scope): the panel only reaches that chat's tabs
  handle('browser:state', ({ companyId, scope }) => host().state(company(companyId), scope))
  handle('browser:scopes', ({ companyId }) => host().openScopes(company(companyId)).map((s) => ({ ...s, label: labelOf(h, s.scope) })))
  handle('browser:bounds', ({ companyId, scope, bounds }) => {
    host().setBounds(company(companyId), scope, bounds)
  })
  handle('browser:navigate', ({ companyId, scope, url }) => wrap(() => host().navigate(company(companyId), scope, addressToUrl(url)), companyId, scope))
  handle('browser:nav', ({ companyId, scope, action }) => wrap(() => host().nav(company(companyId), scope, action), companyId, scope))
  handle('browser:tab', ({ companyId, scope, op, tabId, url }) =>
    wrap(() => {
      const id = company(companyId)
      if (op === 'new') {
        const v = url ? host().check(addressToUrl(url)) : null
        if (v && !v.ok) throw new BrowserError(v.reason)
        host().openTab(id, scope, v?.ok ? v.url : undefined)
      } else if (op === 'select') host().selectTab(id, scope, tabId ?? '')
      else host().closeTab(id, scope, tabId ?? '')
    }, companyId, scope)
  )
  handle('browser:takeover', ({ companyId, scope, on }) => wrap(() => host().setTakeover(company(companyId), scope, on), companyId, scope))
  handle('browser:openShot', async ({ companyId, id }) => {
    const p = host().shotPath(company(companyId), id)
    if (!p) throw new HiveError('not_found', 'That screenshot is gone')
    const err = await shell.openPath(p)
    if (err) throw new HiveError('internal', err)
  })
  handle('browser:clear', ({ companyId, scope }) => wrap(() => host().clear(company(companyId)), companyId, scope))
}

function labelOf(h: Hive, scope: string): string {
  const quiet = (f: () => string | null | undefined): string | null => {
    try {
      return f() || null
    } catch {
      return null // the task or conversation is gone: its tabs still show
    }
  }
  return scopeLabel(scope, {
    task: (id) => quiet(() => h.company.task(id).identifier),
    chat: (id) => quiet(() => h.forum?.store.channel(id).topic)
  })
}

function companyExists(h: Hive, id: string): boolean {
  try {
    return !!h.company.passport(id)
  } catch {
    return false
  }
}

/** §12.5: where command-made files go and how they are indexed (the business stamped at once). */
export function artifactSink(h: Hive): import('../artifactSave').ArtifactSink {
  return {
    root: h.paths.artifactsRoot,
    companyOf: (kind, id) => {
      const row = kind === 'session' ? h.store.getSession(id) : h.store.getRun(id)
      return row ? ((row as { companyId?: string | null }).companyId ?? PERSONAL_COMPANY_ID) : undefined
    },
    index: (abs, companyId) => h.indexer?.indexFile(abs, companyId) ?? null
  }
}

/** §12.5: the business's own places a page may be given a file from: its artifacts, its folder, its projects. */
export function uploadRoots(h: Hive, companyId: string): string[] {
  const roots = [h.paths.artifactsRoot]
  try {
    roots.push(h.company.workspaceDir(companyId))
  } catch {
    /* no folder yet */
  }
  try {
    const sql =
      companyId === PERSONAL_COMPANY_ID
        ? 'SELECT r.path AS p FROM repos r WHERE NOT EXISTS (SELECT 1 FROM company_repos cr JOIN company_passports cp ON cp.id = cr.company_id WHERE cr.repo_id = r.id AND cp.id != ?)'
        : 'SELECT r.path AS p FROM repos r JOIN company_repos cr ON cr.repo_id = r.id WHERE cr.company_id = ?'
    for (const r of h.store.db.prepare(sql).all(companyId) as { p: string }[]) if (r.p) roots.push(r.p)
    const wts = h.store.db
      .prepare('SELECT w.path AS p FROM worktrees w WHERE w.repo_id IN (SELECT repo_id FROM company_repos WHERE company_id = ?) OR w.run_id IN (SELECT id FROM runs WHERE company_id = ?)')
      .all(companyId, companyId) as { p: string }[]
    for (const r of wts) if (r.p) roots.push(r.p)
  } catch {
    /* the folder and artifacts only */
  }
  return roots
}

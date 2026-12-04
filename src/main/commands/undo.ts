/**
 * CLI-FIRST.md §7: the inverse of a call, when one exists. `before` runs before the call (it reads what the call will
 * change); `inverse` builds the command that puts it back. Only the founder runs an undo (activity undo).
 */
import type { UndoSpec } from './audit'
import type { DB } from '../db'
import { Limits } from './limits'

type Invoke = (channel: string, req: unknown) => Promise<unknown>
interface UndoRule {
  before?: (req: Record<string, unknown>, invoke: Invoke, db: DB) => Promise<unknown>
  inverse: (req: Record<string, unknown>, before: unknown) => UndoSpec | null
}

const flip = (path: string, key: string, dflt = true) =>
  ({ inverse: (req) => ({ path: path.split(' '), args: { ...req, [key]: !(req[key] ?? dflt) } }) }) satisfies UndoRule

export const UNDO: Record<string, UndoRule> = {
  'business pause': flip('business pause', 'paused'),
  'business archive': flip('business archive', 'archived'),
  'business autopilot set': flip('business autopilot set', 'on'),
  'business playbook pause': flip('business playbook pause', 'paused'),
  'business playbook on': { inverse: (req) => ({ path: ['business', 'playbook', 'off'], args: { companyId: req.companyId, playbookId: req.playbookId } }) },
  'agent pause': { inverse: (req) => ({ path: ['agent', 'resume'], args: { id: req.id } }) },
  'agent resume': { inverse: (req) => ({ path: ['agent', 'pause'], args: { id: req.id } }) },
  'workflow schedule enable': flip('workflow schedule enable', 'enabled'),
  'slack trigger enable': flip('slack trigger enable', 'enabled'),
  'memory pause': flip('memory pause', 'paused'),
  'cloud pause': flip('cloud pause', 'paused'),
  'cloud pause business': flip('cloud pause business', 'paused'),
  'task update': {
    before: async (req, invoke) => invoke('tasks:get', { id: req.id }),
    inverse: (req, before) => {
      const patch = req.patch as Record<string, unknown> | undefined
      const task = (before as { task?: Record<string, unknown> } | null)?.task ?? (before as Record<string, unknown> | null)
      if (!patch || !task) return null
      const prev: Record<string, unknown> = {}
      for (const k of Object.keys(patch)) prev[k] = task[k] ?? null
      return { path: ['task', 'update'], args: { id: req.id, patch: prev } }
    }
  },
  // the business's own (or the default) values before: null where none was set, so the undo drops what the call added
  'spend limits set': {
    before: async (req, _invoke, db) => {
      const s = new Limits(db).raw()
      const co = typeof req.companyId === 'string' ? req.companyId : null
      return co ? (s.perCompany?.[co] ?? {}) : s
    },
    inverse: (req, before) => {
      if (!before || typeof before !== 'object') return null
      const b = before as Record<string, unknown>
      const args: Record<string, unknown> = typeof req.companyId === 'string' ? { companyId: req.companyId } : {}
      for (const k of ['depth', 'concurrency', 'spendUsdPerDay']) if (req[k] !== undefined || req.reset === true) args[k] = typeof b[k] === 'number' ? b[k] : null
      return Object.keys(args).some((k) => k !== 'companyId') ? { path: ['spend', 'limits', 'set'], args } : null
    }
  },
  'app settings set': {
    before: async (_req, invoke) => invoke('settings:get', undefined),
    inverse: (req, before) => {
      if (!before || typeof before !== 'object') return null
      const prev: Record<string, unknown> = {}
      for (const k of Object.keys(req)) prev[k] = (before as Record<string, unknown>)[k]
      return { path: ['app', 'settings', 'set'], args: prev }
    }
  }
}

/**
 * CLI-FIRST.md §7: the inverse of a call, when one exists. `before` runs before the call (it reads what the call will
 * change); `inverse` builds the command that puts it back. Only the founder runs an undo (activity undo).
 */
import type { UndoSpec } from './audit'

type Invoke = (channel: string, req: unknown) => Promise<unknown>
interface UndoRule {
  before?: (req: Record<string, unknown>, invoke: Invoke) => Promise<unknown>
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

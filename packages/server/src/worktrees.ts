/**
 * One worktree per task, each with its own branch and port. Git operations on a project's main checkout are
 * serialized (one lock per checkout); ports come from a fixed range, unique among live worktrees (enforced by a
 * unique index). Old worktrees are removed once their agents ended long enough ago and they hold no changes.
 */
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { newId, PrincipiaError, type Worktree } from '@principia/protocol'
import type { Core } from './core.ts'
import { git, isGitRepo } from './git.ts'
import type { Projects } from './projects.ts'
import { toWorktree } from './rows.ts'
import { iso, KeyedMutex, randomToken, slugify } from './util.ts'

export class Worktrees {
  private readonly core: Core
  private readonly projects: Projects
  /** one lock per main checkout */
  readonly locks = new KeyedMutex()

  constructor(core: Core, projects: Projects) {
    this.core = core
    this.projects = projects
  }

  get(id: string): Worktree {
    const r = this.core.db.get('SELECT * FROM worktrees WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no worktree ${id}`)
    return toWorktree(r)
  }

  list(projectId: string | undefined, includeRemoved: boolean): Worktree[] {
    return this.core.db
      .all('SELECT * FROM worktrees WHERE (:p IS NULL OR project_id = :p) AND (:all = 1 OR removed_at IS NULL) ORDER BY id DESC', {
        p: projectId ?? null,
        all: includeRemoved ? 1 : 0,
      })
      .map(toWorktree)
  }

  /** reserves the lowest free port and the row (sync, so two creates never pick the same port) */
  private reserve(w: Omit<Worktree, 'port' | 'removedAt' | 'createdAt'>): Worktree {
    const { db, config, clock } = this.core
    return db.tx(() => {
      const used = new Set(db.all<{ port: number }>('SELECT port FROM worktrees WHERE removed_at IS NULL').map((r) => Number(r.port)))
      let port = -1
      for (let p = config.portRange[0]; p <= config.portRange[1]; p++) {
        if (!used.has(p)) {
          port = p
          break
        }
      }
      if (port < 0) throw new PrincipiaError('limit_exceeded', 'no free worktree port left', { hint: 'remove old worktrees' })
      const createdAt = iso(clock.now())
      db.run(
        `INSERT INTO worktrees(id, project_id, path, branch, base_ref, port, created_at)
         VALUES (:id, :projectId, :path, :branch, :baseRef, :port, :createdAt)`,
        { id: w.id, projectId: w.projectId, path: w.path, branch: w.branch, baseRef: w.baseRef, port, createdAt },
      )
      return this.get(w.id)
    })
  }

  async create(a: { projectId: string; branch?: string | undefined; baseRef?: string | undefined; hint?: string }): Promise<Worktree> {
    const p = this.projects.assertActive(a.projectId)
    if (!(await isGitRepo(p.repoPath))) throw new PrincipiaError('conflict', `${p.name} is not a git checkout; run agents in its main folder`)
    return this.locks.run(p.repoPath, async () => {
      let baseRef = a.baseRef
      if (!baseRef) {
        baseRef = p.defaultBranch
        try {
          await git(['rev-parse', '--verify', '--quiet', `origin/${p.defaultBranch}`], p.repoPath)
          baseRef = `origin/${p.defaultBranch}`
        } catch {
          // no remote branch: base on the local one
        }
      }
      const branch = a.branch ?? `principia/${slugify(a.hint ?? 'task').slice(0, 24)}-${randomToken(4).toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 5)}`
      const dir = join(this.core.config.dataDir, 'worktrees', p.slug)
      await mkdir(dir, { recursive: true })
      const path = join(dir, branch.replace(/[^A-Za-z0-9._-]+/g, '-'))
      if (existsSync(path)) throw new PrincipiaError('conflict', `a worktree folder already exists at ${path}`)
      const wt = this.reserve({ id: newId('worktree', this.core.clock.now()), projectId: p.id, path, branch, baseRef })
      try {
        await git(['worktree', 'add', '-b', branch, path, baseRef], p.repoPath)
      } catch (e) {
        this.core.db.run('DELETE FROM worktrees WHERE id = :id', { id: wt.id })
        throw e
      }
      this.core.log.info('worktree created', { worktreeId: wt.id, path, port: wt.port })
      return wt
    })
  }

  liveAgentIn(worktreeId: string): boolean {
    return (
      this.core.db.get(`SELECT 1 FROM agents WHERE worktree_id = :id AND (state NOT IN ('done','failed','interrupted') OR resume_pending = 1) LIMIT 1`, { id: worktreeId }) !== undefined
    )
  }

  async remove(id: string, force: boolean): Promise<Worktree> {
    const wt = this.get(id)
    if (wt.removedAt) return wt
    if (this.liveAgentIn(id)) throw new PrincipiaError('conflict', 'an agent is running in this worktree', { hint: 'stop it first' })
    const p = this.projects.get(wt.projectId)
    await this.locks.run(p.repoPath, async () => {
      if (existsSync(wt.path)) await git(['worktree', 'remove', ...(force ? ['--force'] : []), wt.path], p.repoPath)
      else await git(['worktree', 'prune'], p.repoPath)
    })
    this.core.db.run('UPDATE worktrees SET removed_at = :now WHERE id = :id', { id, now: iso(this.core.clock.now()) })
    return this.get(id)
  }

  /**
   * Throws away a worktree made for a launch that never started: removes it even with changes (there are none yet)
   * and deletes its branch, so a retried launch leaves nothing behind.
   */
  async discard(id: string): Promise<void> {
    const wt = await this.remove(id, true)
    const p = this.projects.get(wt.projectId)
    await this.locks.run(p.repoPath, async () => {
      await git(['branch', '-D', '--', wt.branch], p.repoPath).catch(() => undefined)
    })
  }

  private readonly skipped = new Set<string>()

  /** Removes clean worktrees whose agents all ended more than the retention ago. Returns the ids removed. */
  async cleanup(now: number): Promise<string[]> {
    const cutoff = iso(now - this.core.config.worktreeRetentionDays * 86_400_000)
    const rows = this.core.db.all<{ id: string; path: string }>(
      `SELECT w.id, w.path FROM worktrees w WHERE w.removed_at IS NULL AND w.created_at < :cutoff
         AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.worktree_id = w.id AND (a.state NOT IN ('done','failed','interrupted') OR a.ended_at IS NULL OR a.ended_at >= :cutoff))`,
      { cutoff },
    )
    const removed: string[] = []
    for (const r of rows) {
      try {
        if (existsSync(r.path) && (await git(['status', '--porcelain'], r.path)).trim() !== '') continue
        await this.remove(r.id, false)
        removed.push(r.id)
      } catch (e) {
        // said once per start: it is tried again every hour, and a repo that is gone stays gone
        if (!this.skipped.has(r.id)) this.core.log.warn('worktree cleanup skipped', { worktreeId: r.id, error: e })
        this.skipped.add(r.id)
      }
    }
    return removed
  }
}

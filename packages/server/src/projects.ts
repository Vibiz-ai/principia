/**
 * Projects are plain folders (usually git checkouts) with a NOTES.md. Each has its own env vars: stored in the one
 * SQLite file, injected only into that project's (non-sandboxed) agents at spawn, never returned, logged or
 * audited (clients see key names only).
 */
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { newId, type Project, PrincipiaError } from '@principia/protocol'
import type { Core } from './core.ts'
import { git, isGitRepo } from './git.ts'
import { envKeysOf, toProject } from './rows.ts'
import { iso, slugify } from './util.ts'

export class Projects {
  private readonly core: Core
  constructor(core: Core) {
    this.core = core
    this.refreshSecrets()
  }

  get(id: string): Project {
    const r = this.core.db.get('SELECT * FROM projects WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no project ${id}`)
    return toProject(r, envKeysOf(this.core.db, id))
  }

  list(includeArchived: boolean, onlyId: string | null = null): Project[] {
    return this.core.db
      .all('SELECT * FROM projects WHERE (:all = 1 OR archived_at IS NULL) AND (:only IS NULL OR id = :only) ORDER BY name', {
        all: includeArchived ? 1 : 0,
        only: onlyId,
      })
      .map((r) => toProject(r, envKeysOf(this.core.db, String(r.id))))
  }

  private uniqueSlug(name: string): string {
    const base = slugify(name)
    for (let i = 1; ; i++) {
      const slug = i === 1 ? base : `${base}-${i}`
      if (!this.core.db.get('SELECT 1 FROM projects WHERE slug = :slug', { slug })) return slug
    }
  }

  async add(a: { name: string; repoUrl?: string | undefined; path?: string | undefined; empty?: boolean | undefined; defaultBranch?: string | undefined }): Promise<Project> {
    const { db, clock, config } = this.core
    const slug = this.uniqueSlug(a.name)
    let repoPath: string
    if (a.path) {
      repoPath = resolve(a.path)
      if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) throw new PrincipiaError('invalid_args', `no folder at ${repoPath}`)
      if (db.get('SELECT 1 FROM projects WHERE repo_path = :p AND archived_at IS NULL', { p: repoPath })) throw new PrincipiaError('conflict', `a project already uses ${repoPath}`)
    } else if (a.empty) {
      // a new git repo with one commit, so worktrees (which branch from a commit) work from the start
      repoPath = join(config.dataDir, 'projects', slug)
      if (existsSync(repoPath)) throw new PrincipiaError('conflict', `${repoPath} already exists`)
      await mkdir(repoPath, { recursive: true })
      await git(['init', '-b', a.defaultBranch || 'main'], repoPath)
      writeFileSync(join(repoPath, 'NOTES.md'), `# ${a.name}\n\nNotes for people and agents working on this project.\n`)
      await git(['add', 'NOTES.md'], repoPath)
      await git(['-c', 'user.name=Principia', '-c', 'user.email=principia@localhost', 'commit', '-m', 'Start project'], repoPath)
    } else {
      repoPath = join(config.dataDir, 'projects', slug)
      await mkdir(join(config.dataDir, 'projects'), { recursive: true })
      await git(['clone', '--', a.repoUrl!, repoPath], config.dataDir, 30 * 60_000)
    }
    let defaultBranch = a.defaultBranch
    if (!defaultBranch && (await isGitRepo(repoPath))) {
      try {
        defaultBranch = (await git(['symbolic-ref', '--short', 'HEAD'], repoPath)).trim()
      } catch {
        defaultBranch = undefined
      }
    }
    const notesPath = join(repoPath, 'NOTES.md')
    if (!existsSync(notesPath)) writeFileSync(notesPath, `# ${a.name}\n\nNotes for people and agents working on this project.\n`)
    const id = newId('project', clock.now())
    db.run(
      `INSERT INTO projects(id, name, slug, repo_path, repo_url, default_branch, notes_path, created_at)
       VALUES (:id, :name, :slug, :repoPath, :repoUrl, :branch, :notesPath, :now)`,
      { id, name: a.name, slug, repoPath, repoUrl: a.repoUrl ?? null, branch: defaultBranch || 'main', notesPath, now: iso(clock.now()) },
    )
    return this.get(id)
  }

  update(a: { projectId: string; name?: string | undefined; defaultBranch?: string | undefined }): Project {
    this.get(a.projectId)
    this.core.db.run('UPDATE projects SET name = COALESCE(:name, name), default_branch = COALESCE(:branch, default_branch) WHERE id = :id', {
      id: a.projectId,
      name: a.name ?? null,
      branch: a.defaultBranch ?? null,
    })
    return this.get(a.projectId)
  }

  archive(id: string): Project {
    const p = this.get(id)
    if (p.archivedAt) return p
    const live = this.core.db.get(`SELECT 1 FROM agents WHERE project_id = :id AND state NOT IN ('done','failed','interrupted') LIMIT 1`, { id })
    if (live) throw new PrincipiaError('conflict', 'end this project’s agents first')
    this.core.db.run('UPDATE projects SET archived_at = :now WHERE id = :id', { id, now: iso(this.core.clock.now()) })
    return this.get(id)
  }

  assertActive(id: string): Project {
    const p = this.get(id)
    if (p.archivedAt) throw new PrincipiaError('conflict', `project ${p.name} is archived`)
    return p
  }

  envSet(projectId: string, key: string, value: string): string[] {
    this.get(projectId)
    this.core.redactor.addSecret(value)
    this.core.db.run(
      'INSERT INTO project_env(project_id, key, value) VALUES (:projectId, :key, :value) ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value',
      { projectId, key, value },
    )
    this.refreshSecrets()
    return envKeysOf(this.core.db, projectId)
  }

  envUnset(projectId: string, key: string): string[] {
    this.get(projectId)
    this.core.db.run('DELETE FROM project_env WHERE project_id = :projectId AND key = :key', { projectId, key })
    this.refreshSecrets()
    return envKeysOf(this.core.db, projectId)
  }

  /** The project's env for spawning its agents. Internal only. */
  env(projectId: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const r of this.core.db.all<{ key: string; value: string }>('SELECT key, value FROM project_env WHERE project_id = :projectId', { projectId })) {
      out[r.key] = r.value
    }
    return out
  }

  refreshSecrets(): void {
    this.core.redactor.setSecrets(this.core.db.all<{ value: string }>('SELECT value FROM project_env').map((r) => r.value))
  }
}

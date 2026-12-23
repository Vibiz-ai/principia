/**
 * The GitHub repos the server's own GitHub login (gh) can see, so a phone can add a project with one tap instead of
 * typing a URL. Reads `gh api user/repos` (own, collaborator and organization repos, most recently pushed first),
 * keeps the list for a short while, and marks the repos that are already projects.
 */
import type { GitHubRepo, Project } from '@principia/protocol'
import type { LoginExec } from './logins.ts'
import { normalizeRepo } from './sessions/parse.ts'

const PAGES = 3
const PER_PAGE = 100
const TTL_MS = 2 * 60_000
const FIELDS = '[.[] | {full_name, clone_url, description, private, pushed_at}]'

type Raw = { full_name: string; clone_url: string; description: string | null; private: boolean; pushed_at: string | null }

export class GitHubRepos {
  private cache: { at: number; loggedIn: boolean; items: Raw[] } | null = null
  private readonly exec: LoginExec
  private readonly gh: string
  private readonly now: () => number
  constructor(exec: LoginExec, gh: string, now: () => number) {
    this.exec = exec
    this.gh = gh
    this.now = now
  }

  private async fetchAll(): Promise<{ loggedIn: boolean; items: Raw[] }> {
    const items: Raw[] = []
    for (let page = 1; page <= PAGES; page++) {
      const path = `user/repos?per_page=${PER_PAGE}&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`
      const r = await this.exec.run(this.gh, ['api', path, '--jq', FIELDS])
      if (r.code !== 0) {
        // gh missing or not logged in: the client offers the GitHub login instead
        if (page === 1) return { loggedIn: false, items: [] }
        break
      }
      let got: Raw[]
      try {
        // out is stdout then stderr: the JSON array is the stdout part
        got = JSON.parse(r.out.slice(r.out.indexOf('['), r.out.lastIndexOf(']') + 1) || '[]') as Raw[]
      } catch {
        break
      }
      items.push(...got)
      if (got.length < PER_PAGE) break
    }
    return { loggedIn: true, items }
  }

  async list(query: string, limit: number, projects: Project[]): Promise<{ loggedIn: boolean; items: GitHubRepo[] }> {
    const t = this.now()
    if (!this.cache || t - this.cache.at > TTL_MS || !this.cache.loggedIn) this.cache = { at: t, ...(await this.fetchAll()) }
    const byRepo = new Map<string, string>()
    for (const p of projects) {
      const k = normalizeRepo(p.repoUrl)
      if (k) byRepo.set(k, p.id)
    }
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const items = this.cache.items
      .filter((r) => {
        const hay = `${r.full_name} ${r.description ?? ''}`.toLowerCase()
        return words.every((w) => hay.includes(w))
      })
      .slice(0, limit)
      .map(
        (r): GitHubRepo => ({
          fullName: r.full_name,
          url: r.clone_url,
          description: r.description || null,
          private: Boolean(r.private),
          pushedAt: r.pushed_at ?? null,
          projectId: byRepo.get(normalizeRepo(r.clone_url) ?? '') ?? null,
        }),
      )
    return { loggedIn: this.cache.loggedIn, items }
  }
}

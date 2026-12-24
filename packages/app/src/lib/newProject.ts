/** What the New project panel offers for what was typed: matching repos, then cloning a typed repo, then an empty project. */
import type { GitHubRepo } from '@principia/protocol'
import { repoSource } from './repoSource.ts'

export type Offer =
  | { kind: 'repo'; repo: GitHubRepo }
  | { kind: 'clone'; url: string; name: string }
  | { kind: 'empty'; name: string }

export function matchRepos(repos: GitHubRepo[], text: string, max = 8): GitHubRepo[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  return repos.filter((r) => words.every((w) => `${r.fullName} ${r.description ?? ''}`.toLowerCase().includes(w))).slice(0, max)
}

/** the repo part of owner/name, the project's name */
export function repoName(fullName: string): string {
  return fullName.split('/').pop() || fullName
}

export function offers(repos: GitHubRepo[], text: string, max = 8): Offer[] {
  const t = text.trim()
  const out: Offer[] = matchRepos(repos, t, max).map((repo) => ({ kind: 'repo', repo }))
  const typed = repoSource(t)
  // a repo typed in full that is not in the list (someone else's, or another host)
  if (typed && !out.some((o) => o.kind === 'repo' && o.repo.url.toLowerCase() === typed.url.toLowerCase())) out.push({ kind: 'clone', ...typed })
  if (t && !typed && t.length <= 80) out.push({ kind: 'empty', name: t })
  return out
}

/** The one project whose name (or repo name) the text mentions as a word; null when none or several. */
export function projectNamedIn<P extends { id: string; name: string; repoUrl: string | null }>(text: string, projects: P[]): P | null {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `
  const names = (p: P) => [p.name, (p.repoUrl ?? '').split('/').pop()?.replace(/\.git$/, '') ?? ''].map((n) => n.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).filter((n) => n.length >= 3)
  const hits = projects.filter((p) => names(p).some((n) => t.includes(` ${n} `)))
  const unique = [...new Map(hits.map((p) => [p.id, p])).values()]
  return unique.length === 1 ? unique[0]! : null
}

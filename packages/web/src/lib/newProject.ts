/** (Same as the phone's, plus a /path on the server.) What the New project panel offers for what was typed: matching repos, then cloning a typed repo, then an empty project. */
import type { GitHubRepo } from '@principia/protocol'
import { repoSource } from './repoSource.ts'

export type Offer =
  | { kind: 'repo'; repo: GitHubRepo }
  | { kind: 'path'; path: string; name: string }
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
  // a folder already on the server (the web is where the owner may know paths)
  if (t.startsWith('/')) return [{ kind: 'path', path: t, name: t.split('/').filter(Boolean).pop() || 'project' }]
  const out: Offer[] = matchRepos(repos, t, max).map((repo) => ({ kind: 'repo', repo }))
  const typed = repoSource(t)
  // a repo typed in full that is not in the list (someone else's, or another host)
  if (typed && !out.some((o) => o.kind === 'repo' && o.repo.url.toLowerCase() === typed.url.toLowerCase())) out.push({ kind: 'clone', ...typed })
  if (t && !typed && t.length <= 80) out.push({ kind: 'empty', name: t })
  return out
}

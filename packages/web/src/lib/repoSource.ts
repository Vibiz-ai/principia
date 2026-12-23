/** "owner/repo", a github.com link or any git URL → what the server clones, named after the repo */
export function repoSource(input: string): { url: string; name: string } | null {
  const t = input.trim().replace(/\/+$/, '')
  if (!t) return null
  const short = /^([\w.-]+)\/([\w.-]+)$/.exec(t)
  if (short) return { url: `https://github.com/${short[1]}/${short[2]!.replace(/\.git$/, '')}.git`, name: short[2]!.replace(/\.git$/, '') }
  const gh = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/.*)?$/.exec(t)
  if (gh) return { url: `https://github.com/${gh[1]}/${gh[2]}.git`, name: gh[2]! }
  if (/^(https:\/\/|git@|ssh:\/\/)/.test(t)) return { url: t, name: (t.split(/[/:]/).pop() ?? 'project').replace(/\.git$/, '') || 'project' }
  return null
}

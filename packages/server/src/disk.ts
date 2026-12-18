import { statfsSync } from 'node:fs'

/** How full the disk holding `path` is, in percent of what an unprivileged process can use. */
export function diskUsedPct(path: string): number {
  const s = statfsSync(path)
  const total = Number(s.blocks)
  if (!total) return 0
  return (1 - Number(s.bavail) / total) * 100
}

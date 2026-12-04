/**
 * CLI-FIRST.md §4 / §11 `--business <name or id>`: a business named the way the founder and General name it. An id, or
 * the name (any case), else one business whose name contains the words (General's "Acm" is Acme: company/hq.ts
 * Hq.company() matched that way before the command layer, and still does). Several matches are a question back,
 * never a guess. Pure.
 */
import { HiveError } from '../../shared/errors'
import { PERSONAL_COMPANY_ID } from '../../shared/company'

export interface NamedBusiness {
  id: string
  name: string
}

/** The business's id; null when none matches; bad_request naming the matches when several do. */
export function businessIdByName(all: readonly NamedBusiness[], q: string): string | null {
  const raw = q.trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  const exact = all.filter((p) => p.id === raw || p.name.toLowerCase() === lower || (lower === 'general' && p.id === PERSONAL_COMPANY_ID))
  if (exact.length === 1) return exact[0]!.id
  if (exact.length > 1) throw new HiveError('bad_request', `"${raw}" names ${exact.map((p) => p.name).join(', ')}: use its id`)
  const partial = all.filter((p) => p.name.toLowerCase().includes(lower))
  if (partial.length === 1) return partial[0]!.id
  if (partial.length > 1) throw new HiveError('bad_request', `"${raw}" matches ${partial.map((p) => p.name).join(', ')}: name one`)
  return null
}

/**
 * CLI-FIRST.md §12.3: more than one person, ready. Table `people(id, name, role, company_ids, created_at)` holds one
 * row today, `founder` (company_ids NULL: every business). `person_id` is on every token, approval, request and audit
 * row, and dispatch checks the (person, caller) pair: a caller acting for a person reaches only that person's
 * businesses. There is no invite flow: the founder is the only person who can exist.
 */
import { HiveError } from '../../shared/errors'
import type { DB } from '../db'

export const FOUNDER_PERSON = 'founder'

export interface Person {
  id: string
  name: string
  role: string
  /** the businesses this person may act in; null = every one */
  companyIds: string[] | null
  createdAt: string
}

interface Row {
  id: string
  name: string
  role: string
  company_ids: string | null
  created_at: string
}

function fromRow(r: Row): Person {
  let ids: string[] | null = null
  if (r.company_ids) {
    try {
      const v = JSON.parse(r.company_ids) as unknown
      ids = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    } catch {
      ids = [] // unreadable: nothing, never everything
    }
  }
  return { id: r.id, name: r.name, role: r.role, companyIds: ids, createdAt: r.created_at }
}

export class People {
  constructor(private readonly db: DB) {}

  get(id: string): Person | null {
    try {
      const r = this.db.prepare('SELECT * FROM people WHERE id = ?').get(id) as Row | undefined
      return r ? fromRow(r) : null
    } catch {
      return null
    }
  }

  list(): Person[] {
    return (this.db.prepare('SELECT * FROM people ORDER BY created_at, id').all() as Row[]).map(fromRow)
  }

  /**
   * May this person act in this business? The founder always (even before the table exists: an older db); anyone else
   * only in their listed businesses. An unknown person reaches nothing.
   */
  mayReach(personId: string, companyId: string | null): boolean {
    if (personId === FOUNDER_PERSON) return true
    const p = this.get(personId)
    if (!p) return false
    if (!companyId) return p.companyIds === null
    return p.companyIds === null || p.companyIds.includes(companyId)
  }

  /** Throws not_found (like any other business the caller may not see) when the person may not act there. */
  check(personId: string, companyId: string | null): void {
    if (personId === FOUNDER_PERSON) return
    if (!this.get(personId)) throw new HiveError('forbidden', 'This person is not known to Principia')
    if (!this.mayReach(personId, companyId)) throw new HiveError('not_found', 'Not found')
  }
}

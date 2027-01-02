/**
 * What people saw in the apps (client.report): one JSON line per event in the data dir, so whoever looks after
 * Principia can find a slow or broken screen without being told. Stays on this server; secrets are redacted.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ArgsOf, ResultOf } from '@principia/protocol'
import type { Redactor } from './redact.ts'

const MAX_BYTES = 2_000_000
type Line = ResultOf<'client.log'>['items'][number]

export class ClientLog {
  private readonly file: string
  private readonly redactor: Redactor

  constructor(dataDir: string, redactor: Redactor) {
    this.file = join(dataDir, 'client-log.jsonl')
    this.redactor = redactor
  }

  add(deviceId: string | null, a: ArgsOf<'client.report'>): void {
    if (existsSync(this.file) && statSync(this.file).size > MAX_BYTES) renameSync(this.file, `${this.file}.1`)
    const lines = a.events.map((e) => `${JSON.stringify(this.redactor.value({ ...e, app: a.app, deviceId }))}\n`)
    appendFileSync(this.file, lines.join(''), { mode: 0o600 })
  }

  /** the newest ones that match, oldest first */
  list(a: ArgsOf<'client.log'>): Line[] {
    const since = a.since ? Date.parse(a.since) : 0
    const all: Line[] = []
    for (const f of [`${this.file}.1`, this.file]) {
      if (!existsSync(f)) continue
      for (const l of readFileSync(f, 'utf8').split('\n')) {
        try {
          const e = JSON.parse(l) as Line
          if (Date.parse(e.at) >= since && (!a.problems || e.kind !== 'timing')) all.push(e)
        } catch {
          // the end of the file, or a line cut by a full disk
        }
      }
    }
    return all.slice(-a.limit)
  }
}

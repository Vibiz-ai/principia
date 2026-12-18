import type { Config } from './config.ts'
import type { Db } from './db.ts'
import type { EventBus } from './events.ts'
import type { Logger } from './log.ts'
import type { Redactor } from './redact.ts'
import type { Clock } from './util.ts'

/** What every module shares. */
export interface Core {
  db: Db
  clock: Clock
  bus: EventBus
  log: Logger
  redactor: Redactor
  config: Config
  /** [0,1) random source (jitter); injectable for tests */
  rng: () => number
}

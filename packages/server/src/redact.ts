/**
 * Secret redaction. Env values never reach logs, the audit log, events, approvals or command results: the redactor
 * knows every project's env values and replaces them anywhere in a string, and it blanks fields whose names say
 * they hold a secret.
 */
export const REDACTED = '[redacted]'

const SECRET_KEY = /(secret|token|password|passwd|passphrase|api[_-]?key|authorization|cookie|private[_-]?key|credential)/i

/** Fields of specific commands that hold secrets though their names do not say so. */
export const SECRET_ARG_FIELDS: Record<string, readonly string[]> = {
  'project.env.set': ['value'],
  'device.pair.complete': ['secret'],
  'push.register': ['token'],
  'invite.accept': ['invite'],
  // a recording never goes to the audit log
  'voice.transcribe': ['audio'],
  'image.upload': ['data'],
  // kept in the client log already
  'client.report': ['events'],
  'connector.connect': ['key'],
}

/** Values shorter than this are not substituted (a secret "1" would redact every digit). */
const MIN_SECRET_LEN = 4

export class Redactor {
  private values: string[] = []
  private env: string[] = []
  private connectors: string[] = []

  /** Replace the set of known secret values (all projects' env values). */
  setSecrets(values: Iterable<string>): void {
    this.env = [...values]
    this.rebuild()
  }

  /** the connected apps' logins (connectors.ts), kept apart so a change of env values does not forget them */
  setConnectorSecrets(values: Iterable<string>): void {
    this.connectors = [...values]
    this.rebuild()
  }

  private rebuild(): void {
    const uniq = new Set<string>()
    for (const v of [...this.env, ...this.connectors]) if (v.length >= MIN_SECRET_LEN) uniq.add(v)
    // longest first so a secret containing another is replaced whole
    this.values = [...uniq].sort((a, b) => b.length - a.length)
  }

  addSecret(v: string): void {
    if (v.length >= MIN_SECRET_LEN && !this.values.includes(v)) this.setSecrets([...this.env, v])
  }

  string(s: string): string {
    let out = s
    for (const v of this.values) if (out.includes(v)) out = out.split(v).join(REDACTED)
    return out
  }

  /**
   * Same-length masking for byte streams with offsets (terminal output to viewers other than the owner): each known
   * value becomes '*' of its length, and a chunk that starts with a secret's tail or ends with its head (a secret
   * cut across chunks) gets that part masked too.
   */
  mask(s: string): string {
    let out = s
    for (const v of this.values) {
      if (out.includes(v)) out = out.split(v).join('*'.repeat(v.length))
      for (let k = Math.min(v.length - 1, out.length); k >= MIN_SECRET_LEN; k--) {
        if (out.endsWith(v.slice(0, k))) {
          out = out.slice(0, out.length - k) + '*'.repeat(k)
          break
        }
      }
      for (let k = Math.min(v.length - 1, out.length); k >= MIN_SECRET_LEN; k--) {
        if (out.startsWith(v.slice(v.length - k))) {
          out = '*'.repeat(k) + out.slice(k)
          break
        }
      }
    }
    return out
  }

  /** Deep copy with secret-named fields blanked and known values replaced. `extraKeys`: more fields to blank. */
  value(v: unknown, extraKeys: readonly string[] = [], depth = 0): unknown {
    if (depth > 20) return REDACTED
    if (typeof v === 'string') return this.string(v)
    if (v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map((x) => this.value(x, extraKeys, depth + 1))
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      out[k] = (SECRET_KEY.test(k) || extraKeys.includes(k)) && x !== null && x !== undefined ? REDACTED : this.value(x, extraKeys, depth + 1)
    }
    return out
  }

  args(cmd: string, args: unknown): unknown {
    return this.value(args, SECRET_ARG_FIELDS[cmd] ?? [])
  }
}

/**
 * Login-expired and usage-limit detection. Input is what the CLI itself reported (API error lines in the transcript,
 * hook messages, the last output before exit), never a screen scrape of a live terminal. A hit pauses the queue and
 * makes an inbox item; a usage limit resumes on its own at the reset time.
 */
export type AccountProblem = { kind: 'login_expired'; resetAt: null } | { kind: 'usage_limit'; resetAt: number | null }

const LOGIN = /(invalid api key|please run \/login|not logged in|oauth token (?:has )?expired|token has expired|authentication_error|login (?:has )?expired|credentials? (?:have |has )?expired)/i
const USAGE = /(usage limit reached|you(?:'|’)ve (?:hit|reached) your (?:usage )?limit|(?:5-hour|weekly|session|daily) limit reached|rate_limit_error|limit will reset|limit reached\s*[·|∙-]\s*resets)/i
/** Claude Code's own form: "Claude AI usage limit reached|1734567890" (epoch seconds of the reset) */
const RESET_EPOCH = /limit reached\|(\d{10})/i

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g
export const stripAnsi = (s: string): string => s.replace(ANSI, '')

/**
 * Only the CLIs' own wordings, for text that can also hold an agent's prose (terminal output, codex replies): a
 * reply like "users who are not logged in are redirected" or "retry on rate_limit_error" must not pause the queue.
 */
const LOGIN_STRICT = /(invalid api key\s*·\s*please run \/login|please run \/login|oauth token (?:has )?expired)/i
const USAGE_STRICT = /(claude ai usage limit reached|you(?:'|’)ve (?:hit|reached) your (?:usage )?limit|(?:5-hour|weekly|session|daily) limit reached\s*[·|∙-]\s*resets)/i

export function detectAccountProblem(text: string, o: { strict?: boolean } = {}): AccountProblem | null {
  if (!text) return null
  const t = stripAnsi(text)
  if ((o.strict ? LOGIN_STRICT : LOGIN).test(t)) return { kind: 'login_expired', resetAt: null }
  if ((o.strict ? USAGE_STRICT : USAGE).test(t)) {
    const m = RESET_EPOCH.exec(t)
    return { kind: 'usage_limit', resetAt: m ? Number(m[1]) * 1000 : null }
  }
  return null
}

/** When a usage limit says nothing about its reset, look again after this long. */
export const DEFAULT_USAGE_RETRY_MS = 60 * 60_000

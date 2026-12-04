/**
 * CLI-FIRST.md §12.2: Claude and Codex logins per business. A business may have its own sign-in of each provider in
 * `<userData>/companies/<slug>/accounts/claude` (CLAUDE_CONFIG_DIR) and `…/codex` (CODEX_HOME). Every local spawn of
 * that business (sessions, chats, workflow steps) uses that folder when it holds a login, else the system login (the
 * founder's own ~/.claude, ~/.codex). Nothing here reads or returns a credential: only whether one is there.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HiveError } from '../../shared/errors'

export const LOGIN_PROVIDERS = ['claude', 'codex'] as const
export type LoginProvider = (typeof LOGIN_PROVIDERS)[number]
export const LOGIN_ENV: Record<LoginProvider, 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'> = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' }
/** what the founder runs (in their own terminal, with the env var set) to sign the business in */
export const LOGIN_ARGV: Record<LoginProvider, readonly string[]> = { claude: ['claude', 'auth', 'login'], codex: ['codex', 'login'] }
/**
 * The founder's own settings the business folder shares with the system one (symlinks, made when the folder is made):
 * the sign-in and the conversation history stay the business's own; settings, instructions and skills stay one copy.
 */
export const SHARED_ENTRIES: Record<LoginProvider, readonly string[]> = {
  claude: ['settings.json', 'CLAUDE.md', 'skills', 'agents', 'commands', 'plugins'],
  codex: ['config.toml', 'AGENTS.md', 'prompts', 'skills']
}

export function isLoginProvider(v: unknown): v is LoginProvider {
  return typeof v === 'string' && (LOGIN_PROVIDERS as readonly string[]).includes(v)
}

export function accountsDir(companyDir: string, provider: LoginProvider): string {
  return path.join(companyDir, 'accounts', provider)
}

/** Does this folder hold a sign-in? Claude: `.claude.json` with an oauthAccount, or `.credentials.json`; Codex: `auth.json`. */
export function hasLogin(dir: string, provider: LoginProvider): boolean {
  try {
    if (provider === 'codex') return fs.statSync(path.join(dir, 'auth.json')).size > 0
    if (fs.existsSync(path.join(dir, '.credentials.json'))) return true
    const j = fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')
    return /"oauthAccount"\s*:\s*\{/.test(j)
  } catch {
    return false
  }
}

export interface LoginState {
  provider: LoginProvider
  /** whose login a spawn of this business uses */
  uses: 'business' | 'system'
  /** the business folder exists (a login was started) */
  prepared: boolean
}

export interface BusinessLoginsDeps {
  /** `<userData>/companies/<slug>` of a business; throws for an unknown one */
  companyDir(companyId: string): string
  /** the founder's own config folders (default ~/.claude, ~/.codex; the login shell's CLAUDE_CONFIG_DIR / CODEX_HOME win) */
  systemDir?(provider: LoginProvider): string
}

export class BusinessLogins {
  constructor(private readonly d: BusinessLoginsDeps) {}

  dir(companyId: string, provider: LoginProvider): string {
    return accountsDir(this.d.companyDir(companyId), provider)
  }

  state(companyId: string): LoginState[] {
    return LOGIN_PROVIDERS.map((provider) => {
      let dir: string | null = null
      try {
        dir = this.dir(companyId, provider)
      } catch {
        dir = null
      }
      return { provider, uses: dir && hasLogin(dir, provider) ? 'business' : 'system', prepared: !!dir && fs.existsSync(dir) }
    })
  }

  /**
   * The env a spawn of this business gets for this adapter: `{ CLAUDE_CONFIG_DIR: <dir> }` when the business has its own
   * login, else nothing (the system login). Never throws: a spawn never fails over this.
   */
  envFor(companyId: string | null | undefined, adapter: string): Record<string, string> {
    if (!companyId || !isLoginProvider(adapter)) return {}
    try {
      const dir = this.dir(companyId, adapter)
      return hasLogin(dir, adapter) ? { [LOGIN_ENV[adapter]]: dir } : {}
    } catch {
      return {}
    }
  }

  /**
   * Makes the business folder (0700) and links the founder's shared settings into it, so `<provider> login` run with
   * the env var set signs this business in. Returns what to run.
   */
  prepare(companyId: string, provider: LoginProvider): { provider: LoginProvider; dir: string; env: Record<string, string>; argv: readonly string[]; shared: string[]; alreadySignedIn: boolean } {
    const dir = this.dir(companyId, provider)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
    const sys = this.d.systemDir?.(provider) ?? defaultSystemDir(provider)
    const shared: string[] = []
    if (path.resolve(sys) !== path.resolve(dir)) {
      for (const name of SHARED_ENTRIES[provider]) {
        const from = path.join(sys, name)
        const to = path.join(dir, name)
        try {
          if (!fs.existsSync(from) || fs.existsSync(to) || isLink(to)) continue
          fs.symlinkSync(from, to)
          shared.push(name)
        } catch {
          /* a setting not shared is only a setting missing */
        }
      }
    }
    return { provider, dir, env: { [LOGIN_ENV[provider]]: dir }, argv: LOGIN_ARGV[provider], shared, alreadySignedIn: hasLogin(dir, provider) }
  }

  /** Signs the business out of this provider: its folder goes (its own conversation history with it); the system login stays. */
  remove(companyId: string, provider: LoginProvider): { provider: LoginProvider; removed: boolean } {
    const dir = this.dir(companyId, provider)
    if (!fs.existsSync(dir)) return { provider, removed: false }
    const root = path.join(this.d.companyDir(companyId), 'accounts')
    if (!path.resolve(dir).startsWith(path.resolve(root) + path.sep)) throw new HiveError('internal', 'Refusing to remove a folder outside the business accounts')
    fs.rmSync(dir, { recursive: true, force: true })
    return { provider, removed: true }
  }
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

export function defaultSystemDir(provider: LoginProvider, env: NodeJS.ProcessEnv = process.env): string {
  if (provider === 'claude') return env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude')
  return env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')
}

/**
 * The CLIs' logins on the server, run from the phone. A login runs the CLI's own command in a pseudo-terminal
 * (`script`), as the user principiad runs as, so the credentials land exactly where agents read them. The phone sees
 * the link and the one-time code the CLI prints; for Claude, which asks for a code back, it sends that code in.
 *
 *   claude  claude auth login          (link, then paste the code the page shows)
 *   codex   codex login --device-auth  (link + code)
 *   gh      gh auth login --web        (link + code), then gh auth setup-git so git over HTTPS uses it
 *   vibiz   vibiz login                (link)
 *
 * What the owner pastes is written to the CLI and never kept or logged.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { type AccountInfo, type AccountTool, AccountTool as AccountToolEnum, type LoginSession, newId, PrincipiaError } from '@principia/protocol'
import { stripAnsi } from './account.ts'
import type { Core } from './core.ts'
import { iso } from './util.ts'

export interface LoginBins {
  claude: string
  codex: string
  gh: string
  vibiz: string
}

export interface LoginExec {
  /** run a status command: exit code and output (stdout + stderr); code null when the binary is missing */
  run(file: string, args: string[]): Promise<{ code: number | null; out: string }>
  /** start a login process with a terminal-like stdin/stdout */
  spawn(file: string, args: string[], env: Record<string, string>): ChildProcess
}

function shq(a: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`
}

export const systemLoginExec: LoginExec = {
  run(file, args) {
    return new Promise((resolve) => {
      execFile(file, args, { timeout: 20_000, maxBuffer: 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout, stderr) => {
        const out = `${String(stdout)}\n${String(stderr)}`
        if (!err) return resolve({ code: 0, out })
        const e = err as NodeJS.ErrnoException & { code?: unknown }
        if (e.code === 'ENOENT') return resolve({ code: null, out: '' })
        resolve({ code: typeof e.code === 'number' ? e.code : 1, out })
      })
    })
  },
  spawn(file, args, env) {
    const fullEnv = { ...process.env, ...env } as Record<string, string>
    // a pseudo-terminal, so the CLIs print their interactive login (util-linux `script` on Linux, BSD `script` on macOS)
    if (process.platform === 'linux') return spawn('script', ['-q', '-e', '-f', '-c', [file, ...args].map(shq).join(' '), '/dev/null'], { env: fullEnv, stdio: 'pipe' })
    if (process.platform === 'darwin') return spawn('script', ['-q', '/dev/null', file, ...args], { env: fullEnv, stdio: 'pipe' })
    return spawn(file, args, { env: fullEnv, stdio: 'pipe' })
  },
}

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/g
const CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/
const TAIL = 4000
const LOGIN_TTL_MS = 15 * 60_000

/** The link worth opening: an auth/device page when the CLI printed several. */
export function pickUrl(text: string): string | null {
  const all = [...stripAnsi(text).matchAll(URL_RE)].map((m) => m[0].replace(/[.,;]+$/, ''))
  return all.find((u) => /oauth|authorize|device|login|auth/i.test(u)) ?? all[0] ?? null
}

export function pickCode(text: string): string | null {
  return CODE_RE.exec(stripAnsi(text))?.[1] ?? null
}

/** Status of one CLI's login from its own status command. Pure: takes what the command returned. */
export function parseStatus(tool: AccountTool, code: number | null, out: string): AccountInfo {
  const base: AccountInfo = { tool, installed: code !== null, loggedIn: false, who: null, expiresAt: null, detail: null }
  if (code === null) return { ...base, detail: 'not installed' }
  const text = stripAnsi(out)
  switch (tool) {
    case 'claude': {
      const start = text.indexOf('{')
      try {
        const j = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)) as { loggedIn?: boolean; email?: string; loginExpiresAt?: string }
        return { ...base, loggedIn: !!j.loggedIn, who: j.email ?? null, expiresAt: j.loginExpiresAt ?? null }
      } catch {
        return { ...base, loggedIn: code === 0 && !/not logged in/i.test(text), detail: code === 0 ? null : text.trim().slice(0, 200) || null }
      }
    }
    case 'codex': {
      const m = /logged in(?: using| as| with)?\s*([^\n]*)/i.exec(text)
      const loggedIn = code === 0 && !!m && !/not logged in/i.test(text)
      return { ...base, loggedIn, who: loggedIn ? m![1]!.trim() || null : null }
    }
    case 'gh': {
      const m = /account\s+(\S+)/i.exec(text)
      return { ...base, loggedIn: code === 0, who: code === 0 ? (m?.[1] ?? null) : null }
    }
    case 'vibiz': {
      const first = text.split('\n').find((l) => l.trim())?.trim() ?? null
      return { ...base, loggedIn: code === 0 && !/not logged in|no key/i.test(text), who: code === 0 ? first : null }
    }
  }
}

interface Running {
  session: LoginSession
  proc: ChildProcess
  buf: string
  answered: Set<string>
  timer: ReturnType<typeof setTimeout>
}

export class Logins {
  private readonly core: Core
  private readonly bins: LoginBins
  private readonly exec: LoginExec
  private readonly running = new Map<string, Running>()
  private readonly ended = new Map<string, LoginSession>()

  constructor(core: Core, bins: LoginBins, exec: LoginExec = systemLoginExec) {
    this.core = core
    this.bins = bins
    this.exec = exec
  }

  async status(tool: AccountTool): Promise<AccountInfo> {
    const args: Record<AccountTool, string[]> = {
      claude: ['auth', 'status'],
      codex: ['login', 'status'],
      gh: ['auth', 'status', '--hostname', 'github.com'],
      vibiz: ['whoami'],
    }
    const r = await this.exec.run(this.bins[tool], args[tool])
    return parseStatus(tool, r.code, r.out)
  }

  async list(): Promise<AccountInfo[]> {
    return Promise.all(AccountToolEnum.options.map((t) => this.status(t)))
  }

  get(id: string): LoginSession {
    const s = this.running.get(id)?.session ?? this.ended.get(id)
    if (!s) throw new PrincipiaError('not_found', `no login ${id}`)
    return s
  }

  /** Starts the login and returns once the CLI printed its link (or after a few seconds, whatever it printed). */
  async start(tool: AccountTool): Promise<LoginSession> {
    for (const r of this.running.values()) if (r.session.tool === tool) this.cancel(r.session.id)
    const cmd: Record<AccountTool, string[]> = {
      claude: ['auth', 'login'],
      codex: ['login', '--device-auth'],
      gh: ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--skip-ssh-key'],
      vibiz: ['login'],
    }
    const now = this.core.clock.now()
    const session: LoginSession = {
      id: newId('login', now),
      tool,
      state: 'starting',
      url: null,
      code: null,
      needsCode: tool === 'claude',
      output: '',
      startedAt: iso(now),
      endedAt: null,
    }
    // no browser on a server: the CLIs print the link instead of opening one
    const proc = this.exec.spawn(this.bins[tool], cmd[tool], { BROWSER: 'echo', NO_COLOR: '1', TERM: 'xterm-256color' })
    const r: Running = { session, proc, buf: '', answered: new Set(), timer: setTimeout(() => this.cancel(session.id, 'timed out after 15 minutes'), LOGIN_TTL_MS) }
    this.running.set(session.id, r)

    const shown = new Promise<void>((resolve) => {
      const giveUp = setTimeout(resolve, 8000)
      let codeWait: ReturnType<typeof setTimeout> | null = null
      const onData = (chunk: Buffer | string) => {
        this.onOutput(r, String(chunk))
        if (!r.session.url) return
        // device-code logins print the code next to the link: wait a moment for it
        if (r.session.code || r.session.needsCode || tool === 'vibiz') {
          clearTimeout(giveUp)
          if (codeWait) clearTimeout(codeWait)
          resolve()
        } else if (!codeWait) codeWait = setTimeout(resolve, 1500)
      }
      proc.stdout?.on('data', onData)
      proc.stderr?.on('data', onData)
      proc.on('exit', () => {
        clearTimeout(giveUp)
        resolve()
      })
    })
    proc.on('error', (e) => this.finish(r, 'failed', e.message))
    proc.on('exit', (code) => void this.onExit(r, code))
    await shown
    return r.session
  }

  input(id: string, text: string): LoginSession {
    const r = this.running.get(id)
    if (!r) throw new PrincipiaError('conflict', 'that login is not running any more')
    r.proc.stdin?.write(`${text.trim()}\r`)
    return r.session
  }

  cancel(id: string, why = 'canceled'): LoginSession {
    const r = this.running.get(id)
    if (!r) return this.get(id)
    r.proc.kill('SIGTERM')
    return this.finish(r, why === 'canceled' ? 'canceled' : 'failed', why)
  }

  /** Stops every login (shutdown). */
  close(): void {
    for (const id of [...this.running.keys()]) this.cancel(id)
  }

  private onOutput(r: Running, chunk: string): void {
    // a canceled login can still flush output: it no longer counts
    if (!this.running.has(r.session.id)) return
    r.buf = (r.buf + chunk).slice(-64 * 1024)
    const text = stripAnsi(r.buf)
    const s = r.session
    const url = s.url ?? pickUrl(text)
    const code = s.code ?? pickCode(text)
    // gh's prompts on the way: open the browser (we print), and let git use these credentials
    const answer = (key: string, re: RegExp, data: string) => {
      if (!r.answered.has(key) && re.test(text)) {
        r.answered.add(key)
        r.proc.stdin?.write(data)
      }
    }
    if (s.tool === 'gh') {
      answer('enter', /press enter to open/i, '\r')
      answer('git', /authenticate git with your github credentials\?/i, 'Y\r')
    }
    const output = text.replace(/\r/g, '').split('\n').filter((l) => l.trim()).join('\n').slice(-TAIL)
    const next: LoginSession = { ...s, url, code, output, state: url ? 'waiting' : s.state }
    if (next.url !== s.url || next.code !== s.code || next.state !== s.state || next.output !== s.output) {
      r.session = next
      if (next.url !== s.url || next.state !== s.state || next.code !== s.code) this.core.bus.publish({ type: 'account.login', login: next })
    }
  }

  private async onExit(r: Running, code: number | null): Promise<void> {
    if (!this.running.has(r.session.id)) return
    const tool = r.session.tool
    let ok = code === 0
    if (ok && tool === 'gh') {
      // git over HTTPS reads gh's token
      const g = await this.exec.run(this.bins.gh, ['auth', 'setup-git', '--hostname', 'github.com'])
      if (g.code !== 0) this.core.log.warn('gh auth setup-git failed', { out: g.out.slice(0, 500) })
    }
    const info = await this.status(tool).catch(() => null)
    if (info) {
      ok = ok && info.loggedIn
      this.core.bus.publish({ type: 'account.updated', account: info })
    }
    this.finish(r, ok ? 'done' : 'failed', ok ? null : `the login ended (exit ${code ?? 'signal'})`)
  }

  private finish(r: Running, state: LoginSession['state'], note: string | null): LoginSession {
    clearTimeout(r.timer)
    this.running.delete(r.session.id)
    const s: LoginSession = {
      ...r.session,
      state,
      endedAt: iso(this.core.clock.now()),
      output: note && state !== 'done' ? `${r.session.output}\n${note}`.slice(-TAIL) : r.session.output,
    }
    this.ended.set(s.id, s)
    // keep the last few for login.get after the end
    if (this.ended.size > 20) this.ended.delete(this.ended.keys().next().value!)
    this.core.bus.publish({ type: 'account.login', login: s })
    this.core.log.info('login ended', { tool: s.tool, state })
    return s
  }
}

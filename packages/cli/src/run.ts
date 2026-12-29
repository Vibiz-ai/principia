/** The CLI itself, as a function of argv and io (main.ts wires it to the process; tests call it directly). */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { PROTOCOL_VERSION, PrincipiaError, type AnyCommand, type CmdRequest, type CmdResponse } from '@principia/protocol'
import { UsageError, commandsUnder, matchCommand, parseCommandArgs, parseJson, parseLeading, type Globals } from './argv.ts'
import { agentContext, commandHelp, groupHelp, topHelp } from './context.ts'
import { EXIT, exitCodeFor, formatResult, terminalSafe } from './format.ts'
import { runHook, runNotify } from './hook.ts'
import { DEFAULT_DAEMON_BIN, DEFAULT_SERVER_BIN, runCommands, serve, serviceFiles, which, writeServiceFiles } from './service.ts'
import { resolveEndpoint, sendCmd, writeLogin, type Endpoint, type Env } from './transport.ts'

export interface Io {
  env: Env
  stdout: (s: string) => void
  stderr: (s: string) => void
  /** all of stdin (hook payloads, --args -) */
  readStdin: (timeoutMs: number) => Promise<string>
  platform?: NodeJS.Platform
  /** test seam: does this socket path exist */
  exists?: (p: string) => boolean
  /** test seam: wait between retries */
  sleep?: (ms: number) => Promise<void>
}

const RETRY_CODES = new Set(['unavailable', 'timeout', 'in_progress'])
const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export async function run(argv: string[], io: Io): Promise<number> {
  // the hook shims parse nothing of ours and must stay fast
  if (argv[0] === 'hook') return runHook(argv[1], { env: io.env, readStdin: io.readStdin, write: io.stdout })
  if (argv[0] === 'notify') return runNotify(argv.slice(1), { env: io.env })

  let globals: Globals = { json: false, help: false }
  try {
    const lead = parseLeading(argv)
    globals = lead.globals
    const [first] = lead.words
    if (first === 'serve') return await serve(argv.slice(argv.indexOf('serve') + 1), io.env, io.stderr)
    if (first === 'agent-context') {
      const words = lead.words.slice(1)
      const m = words.length ? matchCommand(words) : null
      if (words.length && (!m || m.used !== words.length)) throw new UsageError(`unknown command "${words.join(' ')}"`)
      if (globals.json) io.stdout(JSON.stringify(agentContext(m?.command), null, 2) + '\n')
      else io.stdout((m ? commandHelp(m.command) : topHelp()) + '\n')
      return EXIT.ok
    }
    if (first === 'service') return await service(lead.words.slice(1), lead.rest, globals, io)
    if (first === 'login') return login(lead.rest, globals, io)
    if (first === 'version' || (argv.length === 1 && argv[0] === '--version')) {
      io.stdout(globals.json ? JSON.stringify({ protocol: PROTOCOL_VERSION }) + '\n' : `principia (protocol ${PROTOCOL_VERSION})\n`)
      return EXIT.ok
    }
    if (first === undefined || first === 'help') {
      const target = first === 'help' ? lead.words.slice(1) : []
      if (target.length === 0) {
        io.stdout(topHelp() + '\n')
        return first === undefined && !globals.help && lead.rest.length > 0 ? EXIT.usage : EXIT.ok
      }
      return help(target, io)
    }

    const match = matchCommand(lead.words)
    if (!match) {
      const under = commandsUnder(lead.words)
      if (under.length) {
        io.stdout(groupHelp(lead.words, under) + '\n')
        return globals.help ? EXIT.ok : EXIT.usage
      }
      for (let n = lead.words.length - 1; n >= 1; n--) {
        const group = commandsUnder(lead.words.slice(0, n))
        if (group.length) {
          io.stderr(groupHelp(lead.words.slice(0, n), group) + '\n\n')
          break
        }
      }
      throw new UsageError(`unknown command "${lead.words.join(' ')}" (principia --help lists them)`)
    }
    const { command } = match
    const args = parseCommandArgs(command, lead.words.slice(match.used), lead.rest, globals)
    if (globals.help) {
      io.stdout(commandHelp(command) + '\n')
      return EXIT.ok
    }
    return await call(command, args, globals, io)
  } catch (e) {
    if (e instanceof UsageError) return fail(new PrincipiaError('bad_request', e.message), globals, io, EXIT.usage)
    return fail(PrincipiaError.from(e), globals, io)
  }
}

function help(words: string[], io: Io): number {
  const m = matchCommand(words)
  if (m && m.used === words.length) io.stdout(commandHelp(m.command) + '\n')
  else {
    const under = commandsUnder(words)
    if (!under.length) throw new UsageError(`unknown command "${words.join(' ')}"`)
    io.stdout(groupHelp(words, under) + '\n')
  }
  return EXIT.ok
}

async function call(command: AnyCommand, flagArgs: Record<string, unknown>, g: Globals, io: Io): Promise<number> {
  let base: Record<string, unknown> = {}
  if (g.args !== undefined) {
    const raw = g.args === '-' ? await io.readStdin(30_000) : g.args
    const parsed = parseJson(raw, '--args')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new UsageError('--args expects a JSON object')
    base = parsed as Record<string, unknown>
  }
  const args = { ...base, ...flagArgs }

  // validate here too: a bad flag is reported before anything is sent, in terms of flags
  const check = command.args.safeParse(args)
  if (!check.success) {
    const issues = check.error.issues.map((i) => ({ ...i, flag: i.path.length ? `--${String(i.path[0]).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}` : null }))
    const msg = issues.map((i) => (i.flag ? `${i.flag}: ${i.message}` : i.message)).join('; ')
    return fail(new PrincipiaError('invalid_args', msg, { details: issues, hint: `principia ${command.name.split('.').join(' ')} --help` }), g, io)
  }

  if (g.wait !== undefined && (!Number.isInteger(g.wait) || g.wait < 0 || g.wait > 600)) throw new UsageError('--wait expects 0-600 seconds')
  const idempotencyKey = g.idempotencyKey ?? (command.mutates ? `cli-${randomUUID()}` : undefined)
  const req: CmdRequest = { cmd: command.name, args, wait: g.wait ?? 0, ...(idempotencyKey ? { idempotencyKey } : {}) }

  const holdS = 'maxWaitS' in command && command.maxWaitS ? waitOf(check.data, command.maxWaitS) : 0
  const timeoutMs = (g.timeoutS ?? holdS + (g.wait ?? 0) + 30) * 1000
  const ep: Endpoint = resolveEndpoint(g, io.env, io.exists)
  const retries = Math.max(0, Math.floor(g.retries ?? 2))
  const sleep = io.sleep ?? sleepMs

  let res: CmdResponse | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      res = await sendCmd(ep, req, timeoutMs)
      if (res.status === 'error' && RETRY_CODES.has(res.error.code) && attempt < retries) {
        await sleep(250 * 2 ** attempt)
        continue
      }
      break
    } catch (e) {
      const err = PrincipiaError.from(e)
      if (RETRY_CODES.has(err.code) && attempt < retries) {
        await sleep(250 * 2 ** attempt)
        continue
      }
      throw err
    }
  }

  if (res.status === 'ok') {
    io.stdout((g.json ? JSON.stringify(res.result, null, 2) : formatResult(res.result, command.name)) + '\n')
    return EXIT.ok
  }
  if (res.status === 'pending_approval') {
    if (g.json) io.stdout(JSON.stringify({ status: 'pending_approval', approval: res.approval, idempotencyKey }, null, 2) + '\n')
    else {
      io.stderr(
        `waiting for the owner to approve (${res.approval.id}).\n` +
          `Re-run with --idempotency-key ${idempotencyKey ?? '<key>'} --wait 600 to get the result once decided.\n`,
      )
    }
    return EXIT.pending
  }
  return fail(PrincipiaError.from(res.error), g, io)
}

/** How long a long-poll command may hold the request: its own timeoutS arg if it has one, else its maxWaitS. */
function waitOf(args: unknown, maxWaitS: number): number {
  const t = (args as { timeoutS?: unknown }).timeoutS
  return typeof t === 'number' ? Math.min(t, maxWaitS) : maxWaitS
}

function fail(err: PrincipiaError, g: Globals, io: Io, exit?: number): number {
  if (g.json) io.stdout(JSON.stringify({ error: err.toJSON() }, null, 2) + '\n')
  else io.stderr(terminalSafe(`error [${err.code}]: ${err.message}\n${err.hint ? `hint: ${err.hint}\n` : ''}`))
  return exit ?? exitCodeFor(err.code)
}

async function service(words: string[], rest: string[], g: Globals, io: Io): Promise<number> {
  const opts = parseSimpleFlags(rest, ['daemon-bin', 'server-bin', 'home'], ['dry-run', 'start', 'json', 'help'])
  if (opts.json) g.json = true
  if (opts.help) g.help = true
  if (words[0] !== 'install' || g.help) {
    io.stdout(
      'principia service install [--daemon-bin <path>] [--server-bin <path>] [--dry-run] [--start]\n\n' +
        'Writes the systemd user units (Linux) for the session daemon and for principiad.\n' +
        '--dry-run prints the files instead of writing them; --start also enables and starts them.\n',
    )
    return g.help ? EXIT.ok : EXIT.usage
  }
  const platform = io.platform ?? process.platform
  // the server runs on one Linux box (memory caps and scopes need systemd); a Mac is a client
  if (platform !== 'linux') throw new UsageError(`service install is for the Linux server, not ${platform}; on a Mac use the web client or the CLI against the server`)
  const daemonName = (opts['daemon-bin'] as string | undefined) ?? DEFAULT_DAEMON_BIN
  const serverName = (opts['server-bin'] as string | undefined) ?? io.env.PRINCIPIA_SERVER_BIN ?? DEFAULT_SERVER_BIN
  const daemonBin = which(daemonName, io.env)
  const serverBin = which(serverName, io.env)
  if (!daemonBin || !serverBin) {
    const missing = [!daemonBin && daemonName, !serverBin && serverName].filter(Boolean).join(' and ')
    throw new PrincipiaError('not_found', `cannot find ${missing}`, { hint: 'install them, or pass --daemon-bin / --server-bin with their paths' })
  }
  const out = serviceFiles({
    home: (opts.home as string | undefined) ?? io.env.HOME ?? homedir(),
    daemonBin,
    serverBin,
    path: io.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  })
  if (opts['dry-run']) {
    if (g.json) io.stdout(JSON.stringify({ files: out.files, next: out.next }, null, 2) + '\n')
    else for (const f of out.files) io.stdout(`# ${f.path}\n${f.content}\n`)
    return EXIT.ok
  }
  const written = writeServiceFiles(out)
  if (g.json) io.stdout(JSON.stringify({ written, next: out.next }, null, 2) + '\n')
  else {
    io.stdout(`wrote:\n${written.map((w) => `  ${w}`).join('\n')}\n`)
    if (!opts.start) io.stdout(`start them with:\n${out.next.map((c) => `  ${c.join(' ')}`).join('\n')}\n`)
    io.stdout('to keep them running after logout: loginctl enable-linger $USER\n')
  }
  return opts.start ? runCommands(out.next, io.env) : EXIT.ok
}

function login(rest: string[], g: Globals, io: Io): number {
  if (g.help || !g.url) {
    io.stdout('principia login --url <principiad url> --auth-token <device token>\n\nSaves them (0600) for when no socket or env is present.\n')
    return g.help ? EXIT.ok : EXIT.usage
  }
  if (rest.length) throw new UsageError(`unexpected argument "${rest[0]}"`)
  try {
    new URL(g.url)
  } catch {
    throw new UsageError(`not a URL: ${g.url}`)
  }
  const path = writeLogin(io.env, { url: g.url, ...(g.authToken ? { token: g.authToken } : {}) })
  io.stdout(g.json ? JSON.stringify({ saved: path }) + '\n' : `saved to ${path}\n`)
  return EXIT.ok
}

/** Tiny flag parser for the local commands' few flags. */
function parseSimpleFlags(rest: string[], valued: string[], bools: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    const m = /^--([^=]+)(?:=(.*))?$/.exec(tok)
    if (!m) throw new UsageError(`unexpected argument "${tok}"`)
    const [, name, inline] = m
    if (bools.includes(name!)) out[name!] = true
    else if (valued.includes(name!)) {
      const v = inline ?? rest[++i]
      if (v === undefined) throw new UsageError(`--${name} needs a value`)
      out[name!] = v
    } else throw new UsageError(`unknown flag --${name}`)
  }
  return out
}

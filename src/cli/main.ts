/**
 * The `principia` CLI entry (CLI-FIRST.md §13.2), bundled as out/main/principia-cli.js and run as
 * `ELECTRON_RUN_AS_NODE=1 <Principia binary> principia-cli.js <args>` by the launcher on every session's PATH
 * (`<userData>/run/bin/principia`) and by Contents/Resources/bin/principia in the app. Opens no database and holds no
 * state: everything is a call over the local socket, where identity and every rule live.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveStdio } from '../main/memory/server/jsonrpc'
import { callOnce, callStream } from './client'
import { loadTools, mcpHandlers } from './mcp'
import { run } from './run'
import { socketPathFor } from '../main/commands/socket'
import { spawn, execFile } from 'node:child_process'
import { runServe } from './serve'
import { capServeLog } from '../main/runtime/serve'
import { COMMAND_SCHEMA_STRING } from '../shared/commands/version'

/** The app's data folder: HIVE_USER_DATA (a test or dev instance), else the installed app's. */
function userDataOf(env: NodeJS.ProcessEnv): string {
  return path.resolve(env.HIVE_USER_DATA?.trim() || path.join(os.homedir(), 'Library', 'Application Support', 'Hive'))
}

function founderToken(env: NodeJS.ProcessEnv): string | null {
  // §12.4 pairing writes it; the business phase builds `principia login`. Read only, never inside a session.
  const userData = userDataOf(env)
  try {
    const t = fs.readFileSync(path.join(userData, 'cli', 'founder.token'), 'utf8').trim()
    return t || null
  } catch {
    return null
  }
}

// `principia … --json | head`: the reader went away; that is the end of the output, not a crash
for (const s of [process.stdout, process.stderr]) {
  s.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EPIPE') process.exit(process.exitCode ?? 0)
    throw e
  })
}

/** All of stdin when something is piped in (keys set); null on a terminal, so nothing waits for typing. */
function readStdin(): Promise<string | null> {
  if (process.stdin.isTTY) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    process.stdin.on('data', (c: Buffer) => {
      size += c.length
      if (size > 1024 * 1024) {
        process.stdin.destroy()
        reject(new Error('stdin is over 1 MB; a key is shorter'))
        return
      }
      chunks.push(c)
    })
    process.stdin.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.once('error', reject)
  })
}

async function main(): Promise<void> {
  const env = process.env
  const code = await run(process.argv.slice(2), {
    env,
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
    call: (socket, e, ms) => callOnce(socket, e, ms),
    stream: (socket, e, onReply, onLine) => {
      const s = callStream(socket, e, onReply, onLine)
      process.once('SIGINT', () => s.close())
      process.once('SIGTERM', () => s.close())
      return s.done
    },
    founderToken: () => founderToken(env),
    readStdin: () => readStdin(),
    login: {
      saveToken: (token) => {
        const dir = path.join(userDataOf(env), 'cli')
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        fs.chmodSync(dir, 0o700)
        const file = path.join(dir, 'founder.token')
        const tmp = `${file}.${process.pid}.tmp`
        fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 })
        fs.renameSync(tmp, file)
        return file
      },
      removeToken: () => {
        const file = path.join(userDataOf(env), 'cli', 'founder.token')
        const had = fs.existsSync(file)
        fs.rmSync(file, { force: true })
        return had
      },
      label: () => {
        let tty = ''
        try {
          tty = process.stdin.isTTY ? path.basename(fs.readlinkSync('/dev/fd/0')) : ''
        } catch {
          tty = ''
        }
        return `${os.userInfo().username}@${os.hostname().replace(/\.local$/, '')}${tty ? ` (${tty})` : ''}${env.TERM_PROGRAM ? `, ${env.TERM_PROGRAM}` : ''}`
      }
    },
    runInteractive: (argv, extra) =>
      new Promise((resolve) => {
        const c = spawn(argv[0]!, argv.slice(1), { env: { ...env, ...extra }, stdio: 'inherit' })
        c.on('exit', (code) => resolve(code ?? 1))
        c.on('error', (e) => {
          process.stderr.write(`principia: ${argv[0]} could not start (${e.message}). Is it installed?\n`)
          resolve(127)
        })
      }),
    serve: (args) => {
      const userData = userDataOf(env)
      return runServe(args, {
        env,
        out: (s) => process.stdout.write(`${s}\n`),
        err: (s) => process.stderr.write(`${s}\n`),
        execPath: process.execPath,
        cliDir: __dirname,
        home: os.homedir(),
        uid: process.getuid?.() ?? 501,
        userData,
        ping: async () => {
          try {
            const r = await callOnce(socketPathFor(userData), { v: 1, schema: COMMAND_SCHEMA_STRING, command: ['status'] }, 3000)
            return r.ok && !r.status && r.result && typeof r.result === 'object' ? (r.result as Record<string, unknown>) : null
          } catch {
            return null
          }
        },
        run: (file, args2, childEnv) =>
          new Promise((resolve) => {
            const c = spawn(file, args2, { env: childEnv, stdio: 'inherit' })
            const fwd = (sig: NodeJS.Signals): void => void c.kill(sig)
            process.on('SIGINT', fwd)
            process.on('SIGTERM', fwd)
            c.on('exit', (code) => resolve(code ?? 0))
            c.on('error', () => resolve(1))
          }),
        spawnDetached: (file, args2, childEnv, logPath) => {
          capServeLog(logPath)
          const fd = fs.openSync(logPath, 'a', 0o600)
          const c = spawn(file, args2, { env: childEnv, detached: true, stdio: ['ignore', fd, fd] })
          c.unref()
          fs.closeSync(fd)
        },
        exec: (file, args2) =>
          new Promise((resolve) => {
            execFile(file, args2, { timeout: 15_000 }, (e, stdout, stderr) => {
              const code = e ? (typeof (e as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((e as unknown as { code: number }).code) : 1) : 0
              resolve({ code, stdout: String(stdout), stderr: String(stderr) })
            })
          }),
        fs: {
          exists: (p) => fs.existsSync(p),
          write: (p, text) => fs.writeFileSync(p, text, { mode: 0o644 }),
          remove: (p) => fs.rmSync(p, { force: true }),
          mkdir: (p) => fs.mkdirSync(p, { recursive: true })
        },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms))
      })
    },
    defaultSocket: () => socketPathFor(userDataOf(env)),
    mcp: async (socket, token) => {
      // stdout is JSON-RPC only from here
      console.log = console.info = console.debug = (...a: unknown[]) => process.stderr.write(a.map(String).join(' ') + '\n')
      const call = (e: Parameters<typeof callOnce>[1], ms: number) => callOnce(socket, e, ms)
      let loaded: Awaited<ReturnType<typeof loadTools>>
      try {
        // attached next to the `hive` server (every session's --mcp-config), the old tool names are that server's
        loaded = await loadTools(call, token, { aliases: env.PRINCIPIA_MCP_ALIASES !== '0' })
      } catch (e) {
        process.stderr.write(`principia mcp: ${e instanceof Error ? e.message : String(e)}\n`)
        loaded = { tools: [], byName: new Map(), caller: 'unknown' }
      }
      await new Promise<void>((resolve) => {
        serveStdio(mcpHandlers(call, token, loaded), { stdin: process.stdin, stdout: process.stdout, onClose: resolve })
        process.on('SIGTERM', resolve)
      })
      return 0
    }
  })
  process.exitCode = code
}

main().catch((e: unknown) => {
  process.stderr.write(`principia: ${e instanceof Error ? e.message : String(e)}\n`)
  process.exitCode = 1
})

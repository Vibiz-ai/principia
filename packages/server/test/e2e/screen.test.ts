/**
 * WHAT THE PERSON SEES: the real web app in a real browser, on a real principiad and session daemon, with an agent as
 * slow as the real one (slow-claude.mjs). Every frame from Enter to the answer is looked at: the message must be there
 * at once and never go away, whatever the VM is still doing. Needs Chrome and a built web app (`pnpm build`).
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { gitRepo } from '../helpers.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKGS = join(HERE, '..', '..', '..')
const CLI_MAIN = join(PKGS, 'cli', 'src', 'main.ts')
const WEB = join(PKGS, 'web', 'dist')
const CHROME = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && existsSync(p))
const READY = !!CHROME && existsSync(join(WEB, 'index.html'))
/** a person takes anything under this for instant; the rest is room for a busy CI machine */
const AT_ONCE_MS = 400

const procs: ChildProcess[] = []
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let root = ''
let port = 0
let env: NodeJS.ProcessEnv = {}

async function until<T>(what: string, f: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await Promise.resolve().then(f).catch(() => null)
    if (v) return v as NonNullable<T>
  }
  throw new Error(`timed out waiting for ${what}`)
}
function start(file: string, args: string[]): ChildProcess {
  const p = spawn(file, args, { env, stdio: 'ignore' })
  procs.push(p)
  return p
}
function cli(...args: string[]): any {
  const r = spawnSync(process.execPath, ['--no-warnings', CLI_MAIN, ...args, '--json'], { env, encoding: 'utf8', timeout: 30_000 })
  if (r.status !== 0) throw new Error(`principia ${args.join(' ')}: ${r.stdout}${r.stderr}`)
  return JSON.parse(r.stdout)
}
const raw = (k: KeyObject) => (k.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('base64url')

/** the page, over Chrome's own debugging protocol */
class Page {
  private n = 0
  private readonly waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>()
  private readonly ws: WebSocket
  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data))
      const w = this.waiting.get(m.id)
      this.waiting.delete(m.id)
      if (m.error) w?.no(new Error(m.error.message))
      else w?.ok(m.result)
    }
  }
  static async open(debugPort: number): Promise<Page> {
    const target = await until('the browser', async () => ((await (await fetch(`http://127.0.0.1:${debugPort}/json`, { signal: AbortSignal.timeout(2_000) })).json()) as any[]).find((t) => t.type === 'page'))
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((ok, no) => {
      ws.onopen = ok
      ws.onerror = () => no(new Error('the browser closed the door'))
      setTimeout(() => no(new Error('the browser did not answer')), 10_000).unref()
    })
    return new Page(ws)
  }
  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.n
    return new Promise((ok, no) => {
      this.waiting.set(id, { ok, no })
      setTimeout(() => this.waiting.delete(id) && no(new Error(`the browser did not answer ${method}`)), 15_000).unref()
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async run<T = any>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  /** Types a message, presses Enter, and looks at every frame until `answer` is on screen. */
  async sendAndWatch(label: string, text: string, answer: string): Promise<{ shownMs: number; goneMs: number; twice: boolean; answerMs: number }> {
    await until(`the ${label} box`, () => this.run(`!!document.querySelector('textarea[aria-label="${label}"]')`))
    await this.run(`document.querySelector('textarea[aria-label="${label}"]').focus()`)
    await this.send('Input.insertText', { text })
    await until('the send button', () => this.run(`!document.querySelector('.composer button[type=submit]').disabled`))
    await this.run(`(() => {
      const w = (window.__watch = { shownMs: -1, goneMs: 0, twice: false, answerMs: -1 })
      let t0 = 0, last = 0
      const look = (now) => {
        const said = [...document.querySelectorAll('.bubble')].filter((b) => b.textContent.includes(${JSON.stringify(text)})).length
        if (said && w.shownMs < 0) w.shownMs = now - t0
        if (!said && w.shownMs >= 0) w.goneMs += now - last
        if (said > 1) w.twice = true
        last = now
        if (document.querySelector('.chat-body')?.textContent.includes(${JSON.stringify(answer)})) w.answerMs = now - t0
        else requestAnimationFrame(look)
      }
      addEventListener('keydown', (e) => { if (e.key === 'Enter') { t0 = last = performance.now(); requestAnimationFrame(look) } }, { capture: true, once: true })
    })()`)
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
    await until('the answer', () => this.run('window.__watch.answerMs > 0'), 20_000)
    return this.run('window.__watch')
  }
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })

describe.skipIf(!READY)('on screen', () => {
  let page: Page

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pscr-'))
    const bin = join(root, 'bin')
    const runDir = join(root, 'run')
    mkdirSync(bin)
    mkdirSync(runDir, { mode: 0o700 })
    writeFileSync(join(bin, 'principia'), `#!/bin/sh\nexec "${process.execPath}" --no-warnings "${CLI_MAIN}" "$@"\n`, { mode: 0o755 })
    copyFileSync(join(HERE, 'slow-claude.mjs'), join(bin, 'claude'))
    chmodSync(join(bin, 'claude'), 0o755)
    port = await freePort()
    env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      TMPDIR: process.env.TMPDIR,
      LANG: 'en_US.UTF-8',
      PRINCIPIA_DATA_DIR: join(root, 'data'),
      PRINCIPIA_RUN_DIR: runDir,
      PRINCIPIA_PORT: String(port),
      PRINCIPIA_CLAUDE_BIN: join(bin, 'claude'),
      PRINCIPIA_HOOK_BIN: join(bin, 'principia'),
      PRINCIPIA_WEB_DIR: WEB,
      PRINCIPIA_DISK_MAX_PCT: '100',
    }
    start(process.execPath, ['--no-warnings', join(PKGS, 'daemon', 'src', 'main.ts'), '--run-dir', runDir])
    await until('the daemon', () => existsSync(join(runDir, 'daemon-v2.sock')))
    start(process.execPath, ['--no-warnings', join(PKGS, 'server', 'src', 'main.ts')])
    await until('principiad', async () => (await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(2_000) })).ok)
    cli('project', 'add', '--args', JSON.stringify({ name: 'Site', path: gitRepo(root) }))

    const pair = cli('device', 'pair', 'start', '--args', JSON.stringify({ name: 'browser' }))
    const res = await fetch(`http://127.0.0.1:${port}/v1/cmd`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-principia-protocol': '2.0' },
      body: JSON.stringify({
        cmd: 'device.pair.complete',
        idempotencyKey: 'pair-screen-0001',
        args: { pairingId: pair.pairingId, secret: pair.qr.secret, name: 'browser', platform: 'web', signPublicKey: raw(generateKeyPairSync('ed25519').publicKey), boxPublicKey: raw(generateKeyPairSync('x25519').publicKey) },
      }),
    })
    const { token } = ((await res.json()) as any).result

    const debugPort = await freePort()
    start(CHROME!, ['--headless=new', '--no-sandbox', '--no-first-run', '--use-mock-keychain', '--password-store=basic', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(root, 'chrome')}`, '--window-size=1280,800', 'about:blank'])
    page = await Page.open(debugPort)
    await page.send('Page.enable')
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('principia.token', ${JSON.stringify(token)}); localStorage.setItem('principia.chatView.2', 'chat')` })
    await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
  }, 60_000)

  afterAll(async () => {
    for (const p of procs) p.kill('SIGTERM')
    await sleep(500)
    for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL')
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })

  const good = (r: Awaited<ReturnType<Page['sendAndWatch']>>) => {
    expect(r.shownMs).toBeGreaterThanOrEqual(0)
    expect(r.shownMs).toBeLessThan(AT_ONCE_MS)
    expect(r.goneMs).toBeLessThan(100)
    expect(r.twice).toBe(false)
    // the agent really was slow: this test saw the wait
    expect(r.answerMs).toBeGreaterThan(2_500)
  }

  it('a message is there at once and stays, in a new chat and in an open one; the apps report what they saw', async () => {
    // a retry starts from home again
    await page.run(`location.hash = '#/'`)
    const fresh = await page.sendAndWatch('Task', 'Build the login page', 'Answer to: 20')
    // its turn is over: a message sent before that waits in the queue, and says so
    await until('the end of the turn', () => cli('agent', 'list').items[0].state === 'idle')
    await until('the box to say so', () => page.run(`!document.querySelector('textarea[aria-label="Message"]').placeholder.includes('turn ends')`))
    const open = await page.sendAndWatch('Message', 'Make it blue', 'Answer to: 12')
    if (process.env.SCREEN_SHOT) writeFileSync(process.env.SCREEN_SHOT, Buffer.from((await page.send('Page.captureScreenshot')).data, 'base64'))
    console.log('on screen:', JSON.stringify({ fresh, open }))
    good(fresh)
    good(open)
    const log = await until('the report', () => {
      const { items } = cli('client', 'log')
      return items.some((e: any) => e.what === 'first reply') ? items : null
    }, 30_000)
    expect(log.map((e: any) => e.what)).toEqual(expect.arrayContaining(['message shown', 'new chat opened', 'first reply in a new chat', 'first reply']))
    expect(readFileSync(join(root, 'data', 'client-log.jsonl'), 'utf8')).not.toContain('login page')
    expect(log.filter((e: any) => e.kind === 'error' || e.kind === 'crash')).toEqual([])
  }, 90_000)
})

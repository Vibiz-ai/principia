/**
 * CLI-FIRST.md §12.4 end to end over the real socket: `principia login` asks to pair with no token, prints the code,
 * the Mac approves, the token is saved; the next command runs as the founder; `principia logout` revokes and removes
 * it. Inside a session, login is refused before it reaches the app.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { callOnce } from '../../../cli/client'
import { run, type CliIo } from '../../../cli/run'
import { startCommandSocket } from '../socket'
import { isPairingCommand, Pairing, pairOverSocket } from '../pairing'
import { makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip

d('principia login / logout', () => {
  it('pairs, works as the founder, and logs out', async () => {
    // eslint-disable-next-line prefer-const -- assigned after the closure that reads it is built
    let pairing!: Pairing
    const f = makeFixture({ people: true, cliDevices: ({ tokens }) => ({ tokens, pairing, cliTarget: () => null }) })
    pairing = new Pairing({ tokens: f.tokens, refuse: async () => null })
    // the Mac card: approve with the code it shows
    pairing.on('changed', (v: { id: string; code: string; status: string }) => {
      if (v.status === 'pending') setTimeout(() => pairing.approve(v.id, v.code, 'mac'), 20)
    })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plogin-'))
    const sock = path.join(dir, 'p.sock')
    const s = await startCommandSocket({
      path: sock,
      handle: (env, peerPid, stream) => {
        const step = !env.token ? isPairingCommand(env.command) : null
        if (step) return pairOverSocket(pairing, step, env, peerPid ?? process.pid, stream)
        return f.layer.call(env, { kind: 'socket', token: env.token ?? null, peerPid, stream })
      }
    })
    let saved: string | null = null
    const out: string[] = []
    const err: string[] = []
    const io: CliIo = {
      env: { PRINCIPIA_SOCKET: sock },
      out: (x) => void out.push(x),
      err: (x) => void err.push(x),
      call: callOnce,
      stream: async () => undefined,
      founderToken: () => saved,
      login: {
        saveToken: (t) => ((saved = t), path.join(dir, 'founder.token')),
        removeToken: () => {
          const had = saved !== null
          saved = null
          return had
        },
        label: () => 'ana@mac (ttys001)'
      }
    }
    try {
      const code = await run(['login'], io)
      expect({ code, err, out }).toMatchObject({ code: 0 })
      expect(err.join('\n')).toMatch(/Code \d{4}/)
      expect(saved).toMatch(/^pct_/)
      expect(f.tokens.devices().map((x) => x.label)).toEqual(['ana@mac (ttys001)'])
      out.length = 0
      expect(await run(['business', 'list', '--json'], io)).toBe(0)
      expect(JSON.parse(out.join('\n'))).toMatchObject({ ok: true, meta: { caller: 'founder/cli' } })
      const tok = saved!
      err.length = 0
      out.length = 0
      const lo = await run(['logout'], io)
      expect({ lo, err, out }).toMatchObject({ lo: 0 })
      expect(saved).toBeNull()
      expect(await run(['business', 'list'], { ...io, env: { PRINCIPIA_SOCKET: sock, PRINCIPIA_TOKEN: tok } })).toBe(5)
      // logout again: not paired, nothing to do
      out.length = 0
      expect(await run(['logout'], io)).toBe(0)
      expect(out).toEqual(['This terminal is not paired.'])
      // inside a Principia session: refused before the socket
      err.length = 0
      expect(await run(['login'], { ...io, env: { ...io.env, HIVE_SPAWN_ID: 's_agenta' } })).toBe(5)
      expect(err.join('')).toMatch(/cannot run inside a Principia session/)
      expect(pairing.pending()).toEqual([])
    } finally {
      await s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * QA pass 2 of the Business phase (CLI-FIRST.md §13.4 / §12): found driving the built app (temp HIVE_USER_DATA) with the
 * real `principia` CLI from shell sessions in Acme and Beta, from a terminal paired with `principia login` /
 * `app cli-devices approve`, and from a fake phone paired over the local Phone API. Each `it.fails` states the behavior
 * the design asks for; all three are fixed now (reads run in /, a no-key answer is not cached, the launcher pins
 * HIVE_USER_DATA with its socket). Live reproductions are in the comments.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { VibizReader } from '../../business/vibiz'
import { launcherScript } from '../cliBin'

describe('§12.1: a vibiz read never picks up a vibiz.json an agent can write', () => {
  // live: `business show --business Acme --fresh` ran vibiz in $TMPDIR/principia-vibiz-XXXX
  // (/var/folders/…/T/principia-vibiz-Em69si). The vibiz CLI (@vibiz/cli 0.3.94, vibiz.js `project:`) walks up from its
  // cwd and takes `project_id` from the first vibiz.json it finds BEFORE it looks at VIBIZ_PROJECT. $TMPDIR (and every
  // folder above it up to /var/folders/<x>/<y>) is writable by every process of the founder, so an agent in any business
  // can write $TMPDIR/vibiz.json and make every business's `business show` (site, payments, inbox) read that project
  // instead of the linked slug, whenever the key reaches it (a shared VIBIZ_API_KEY reaches every project). 13.4.1 says
  // "each read runs in an empty temp folder (no vibiz.json is ever picked up)".
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-vibiz-cwd-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('no folder from the read\'s cwd up to / is one this user can write a vibiz.json into', async () => {
    const cwds: string[] = []
    const reader = new VibizReader({
      exec: async (_argv, o) => {
        cwds.push(o.cwd)
        return { code: 0, stdout: '{}', stderr: '' }
      },
      keyOf: () => 'vz_sk_test',
      baseEnv: () => ({ PATH: '/usr/bin:/bin', HOME: tmp })
    })
    await reader.read('co_a', 'acme-shop')
    expect(cwds.length).toBeGreaterThan(0)
    const writable: string[] = []
    for (let dir = path.resolve(cwds[0]!); ; dir = path.dirname(dir)) {
      try {
        fs.accessSync(dir, fs.constants.W_OK)
        writable.push(dir)
      } catch {
        /* not writable: fine */
      }
      if (path.dirname(dir) === dir) break
    }
    expect(writable).toEqual([])
  })

  // live: after `business show` answered "This business has no VIBIZ_API_KEY", `printf … | principia keys set --name
  // VIBIZ_API_KEY --business Acme` succeeded, and `business show --business Acme` still said "no VIBIZ_API_KEY" (the
  // cached answer, up to 60 s); only `--fresh` read again.
  it('a "no key" answer is not served from the cache once the business has a key', async () => {
    let key: string | null = null
    let runs = 0
    const reader = new VibizReader({
      exec: async () => {
        runs++
        return { code: 0, stdout: '{}', stderr: '' }
      },
      keyOf: () => key,
      baseEnv: () => ({ PATH: '/usr/bin:/bin', HOME: tmp })
    })
    const first = await reader.read('co_a', 'acme-shop')
    expect(first.error).toMatch(/no VIBIZ_API_KEY/)
    key = 'vz_sk_now_set'
    const second = await reader.read('co_a', 'acme-shop')
    expect(runs).toBeGreaterThan(0)
    expect(second.error).toBeNull()
  })
})

describe('§12.4: a dev or QA instance\'s principia pairs with its own data folder', () => {
  // live: an instance started with HIVE_USER_DATA=<tmp> writes <tmp>/run/bin/principia, which pins PRINCIPIA_SOCKET to
  // <tmp>/run/principia.sock but not HIVE_USER_DATA. Run from a plain terminal (no HIVE_USER_DATA), `principia login`
  // pairs with the <tmp> instance and then writes the founder token to ~/Library/Application Support/Hive/cli/
  // founder.token (the installed app's file, replacing the founder's real paired token); every later call from that
  // terminal reads the installed app's token file and sends it to the <tmp> instance's socket. The token file and the
  // socket must belong to the same instance.
  it('the launcher pins the instance\'s data folder together with its socket', () => {
    const ud = '/tmp/qa-instance'
    const text = launcherScript('/x/Electron', '/x/out/main/principia-cli.js', path.join(ud, 'run', 'principia.sock'))
    expect(text).toMatch(/HIVE_USER_DATA/)
  })
})

/**
 * Fixer of the UI phase (CLI-FIRST.md §13.6, §12.4): the window's writes keep only their status in cmd_requests (a
 * paired terminal's `request show` must not read a pairing link the window got), and window-only writes are audited.
 */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI, FOUNDER_UI } from '../../../shared/commands/types'
import { UI_ONLY_WRITES, byChannel } from '../../../shared/commands/registry'
import { statusOnly, WINDOW_RESULT_NOT_KEPT } from '../dispatch'
import { argsHash } from '../requests'
import { CO_A, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const SECRET_LINK = 'https://principia.app/pair#mac=http://127.0.0.1:50191&code=4d23355d'

d('§12.4: a window write\'s answer is not kept for request show', () => {
  it('a facade write (CommandLayer.ui) keeps its status, and a paired terminal reads no result', async () => {
    const f = makeFixture()
    expect(await f.layer.ui('company:pause', { id: CO_A, paused: true }, () => SECRET_LINK)).toBe(SECRET_LINK)
    const rid = f.audit.list()[0]!.requestId!
    const shown = await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: rid } }, as(FOUNDER_CLI))
    expect(shown.ok).toBe(true)
    expect(JSON.stringify(shown)).not.toContain('4d23355d')
    expect(shown).toMatchObject({ result: { status: 'done', outcome: { ok: true, result: null, meta: { warning: WINDOW_RESULT_NOT_KEPT } } } })
  })

  it('a write through cmd:run (call() as founder/ui) keeps only its status too; the window still gets the answer', async () => {
    const f = makeFixture({ handlers: { 'company:pause': () => SECRET_LINK } })
    const r = await f.layer.call({ v: 1, command: ['business', 'pause'], args: { id: CO_A, paused: true }, requestId: 'ui_pause_secret1', yes: true }, as(FOUNDER_UI))
    expect(r).toMatchObject({ ok: true, result: SECRET_LINK })
    expect(JSON.stringify(f.requests.get('founder', 'ui_pause_secret1'))).not.toContain('4d23355d')
    // the CLI's own writes still keep their answer (replay needs it)
    const cli = await f.layer.call({ v: 1, command: ['business', 'pause'], args: { id: CO_A, paused: false }, requestId: 'cli_pause_0001', yes: true }, as(FOUNDER_CLI))
    expect(cli).toMatchObject({ ok: true, result: SECRET_LINK })
    expect(f.requests.get('founder', 'cli_pause_0001')!.outcome).toMatchObject({ result: SECRET_LINK })
  })

  it('a row kept whole before the fix is shown without its result to anyone but the window', async () => {
    const f = makeFixture()
    f.requests.begin('founder', 'r_oldwindow01', 'cloud phone pair-link', argsHash('cloud phone pair-link', {}))
    f.requests.finish('founder', 'r_oldwindow01', 'done', { ok: true, result: { link: SECRET_LINK }, meta: { command: 'cloud phone pair-link', requestId: 'r_oldwindow01', caller: 'founder/ui', schema: '' } })
    const cli = await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: 'r_oldwindow01' } }, as(FOUNDER_CLI))
    expect(JSON.stringify(cli)).not.toContain('4d23355d')
    const win = await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: 'r_oldwindow01' } }, as(FOUNDER_UI))
    expect(JSON.stringify(win)).toContain('4d23355d')
  })

  it('statusOnly leaves errors and waiting answers as they are', () => {
    const meta = { command: 'x', requestId: null, caller: 'founder/ui', schema: '' }
    const err = { ok: false as const, error: { code: 'conflict' as const, message: 'no' }, meta }
    expect(statusOnly(err)).toBe(err)
    const prog = { ok: true as const, status: 'in_progress' as const, meta }
    expect(statusOnly(prog)).toBe(prog)
  })
})

d('§13.6 acceptance 3: window-only writes are in activity list as founder/ui', () => {
  it('every UI_ONLY write is a channel no command names', () => {
    for (const ch of UI_ONLY_WRITES) expect(byChannel(ch)).toBeFalsy()
  })
  it('a pasted image is audited by size, not bytes; a failed window-only write is audited as an error', async () => {
    const f = makeFixture()
    await f.layer.ui('sessions:saveImage', { id: 's_agenta', data: new Uint8Array(2048), type: 'image/png' }, () => ({ path: '/tmp/x.png' }))
    await expect(f.layer.ui('departments:reorder', { companyId: CO_A, ids: [] }, () => Promise.reject(new Error('nope')))).rejects.toThrow('nope')
    const rows = f.audit.list()
    expect(rows.map((r) => [r.command, r.outcome, r.callerId]).sort()).toEqual([
      ['departments:reorder', 'error', 'founder/ui'],
      ['sessions:saveImage', 'ok', 'founder/ui']
    ])
    expect(String(rows.find((r) => r.command === 'sessions:saveImage')!.args)).toContain('"data":{"bytes":2048}')
  })
  it('onboarding:launch is filed under the business it created; window-only reads are not audited', async () => {
    const f = makeFixture()
    await f.layer.ui('onboarding:launch', { draftId: 'd1', input: {} }, () => ({ companyId: CO_A, journalId: 'j1', status: 'done', steps: [] }))
    await f.layer.ui('company:logos', {}, () => ({}))
    const rows = f.audit.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ command: 'onboarding:launch', companyId: CO_A })
  })
})

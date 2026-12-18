import { readFileSync, writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { type Harness, harness, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

describe('backups', () => {
  it('makes an encrypted online backup and a restore drill opens and checks it', async () => {
    h = await harness()
    const p = await project(h)
    await h.ok('project.env.set', { projectId: p.id, key: 'SECRET', value: 'plaintext-should-not-show' })
    const b = await h.ok('backup.run', {})
    expect(b.sizeBytes).toBeGreaterThan(0)
    const raw = readFileSync(b.location)
    expect(raw.includes(Buffer.from('plaintext-should-not-show'))).toBe(false)
    expect(raw.subarray(0, 8).toString()).toBe('PRNCBK1\n')
    const drill = await h.ok('backup.drill', { backupId: b.id })
    expect(drill.ok).toBe(true)
    expect(drill.checks.map((c: any) => c.name)).toEqual(['sha256', 'decrypt', 'integrity_check', 'schema', 'tables'])
    expect(drill.backup.verifiedAt).not.toBeNull()
    expect(drill.checks.find((c: any) => c.name === 'tables').detail).toContain('projects=1')
  })

  it('a tampered backup fails its drill and lands in the inbox', async () => {
    h = await harness()
    const b = await h.ok('backup.run', {})
    const raw = readFileSync(b.location)
    const i = raw.length - 5
    raw.writeUInt8(raw.readUInt8(i) ^ 0xff, i)
    writeFileSync(b.location, raw)
    const drill = await h.ok('backup.drill', {})
    expect(drill.ok).toBe(false)
    expect(drill.checks.filter((c: any) => !c.ok).map((c: any) => c.name)).toEqual(['sha256', 'decrypt'])
    expect((await h.ok('inbox.list', {})).items.some((i: any) => i.kind === 'backup_failed')).toBe(true)
  })

  it('the tick makes a daily backup', async () => {
    h = await harness()
    await h.srv.tick(h.clock.now())
    expect((await h.ok('backup.list', {})).items).toHaveLength(1)
  })
})

/** QA's fake opener: a dev build logs open-url links to a file; a packaged app never does. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { devOpener } from '../devOpener'

describe('devOpener', () => {
  it('logs links in a dev build with HIVE_DEV_OPEN_URL_LOG, and is off when packaged or unset', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opener-'))
    const file = path.join(dir, 'opened.log')
    try {
      const open = devOpener({ HIVE_DEV_OPEN_URL_LOG: file }, false)
      expect(open).not.toBeNull()
      await open!('https://example.com/a')
      await open!('https://example.com/b')
      expect(fs.readFileSync(file, 'utf8')).toBe('https://example.com/a\nhttps://example.com/b\n')
      expect(devOpener({ HIVE_DEV_OPEN_URL_LOG: file }, true)).toBeNull()
      expect(devOpener({}, false)).toBeNull()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

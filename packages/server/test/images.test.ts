import { parseClaudeLine } from '../src/agents.ts'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IMAGE_ID, IMAGE_PART_CHARS, splitImages, withImages } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { Images } from '../src/images.ts'

const jpeg = (n: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7)])
const fresh = () => new Images(join(mkdtempSync(join(tmpdir(), 'principia-img-')), 'images'))

describe('pictures in messages', () => {
  it('keeps a picture sent in parts as a private file and gives it back', async () => {
    const im = fresh()
    const pic = jpeg(200_000)
    const all = pic.toString('base64')
    const parts = Math.ceil(all.length / IMAGE_PART_CHARS)
    expect(parts).toBe(3)
    let path = ''
    // any order: a retry can overtake
    for (const part of [1, 0, 2]) {
      const r = await im.part('d1', { uploadId: 'upload-0', part, parts, mime: 'image/jpeg', data: all.slice(part * IMAGE_PART_CHARS, (part + 1) * IMAGE_PART_CHARS) })
      expect(r === null).toBe(part !== 2)
      path = r ?? ''
    }
    expect(readFileSync(path).equals(pic)).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const id = path.split('/').pop()!
    expect(id).toMatch(IMAGE_ID)
    const got = [await im.get(id, 0), await im.get(id, 1), await im.get(id, 2)]
    expect(got.map((g) => g.data).join('')).toBe(all)
    expect(got[0]).toMatchObject({ mime: 'image/jpeg', parts: 3 })
  })

  it('answers a retried last part with the same file, and names it by what it is', async () => {
    const im = fresh()
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)])
    const part = { uploadId: 'upload-1', part: 0, parts: 1, mime: 'image/jpeg' as const, data: png.toString('base64') }
    const first = await im.part('d1', part)
    expect(first).toMatch(/\.png$/)
    expect(await im.part('d1', part)).toBe(first)
  })

  it('refuses what is not a picture, and any other file', async () => {
    const im = fresh()
    await expect(im.part('d1', { uploadId: 'upload-2', part: 0, parts: 1, mime: 'image/png', data: Buffer.from('#!/bin/sh echo hello').toString('base64') })).rejects.toThrow(/not a JPEG/)
    await expect(im.get('../principiad.env', 0)).rejects.toThrow(/not a picture id/)
    await expect(im.get('img_00000000000000000000.jpg', 0)).rejects.toThrow(/no longer/)
  })

  it('splits a message into its words and pictures', () => {
    const p = '/Users/me/Library/Application Support/P/images/img_0123456789abcdef0123.jpg'
    expect(splitImages(withImages('look', [p, p]))).toEqual({ text: 'look', images: ['img_0123456789abcdef0123.jpg', 'img_0123456789abcdef0123.jpg'] })
    expect(splitImages(withImages('', [p]))).toEqual({ text: '', images: ['img_0123456789abcdef0123.jpg'] })
    expect(splitImages('  plain [text] ')).toEqual({ text: '  plain [text] ', images: [] })
  })
})

it('reads a message of several lines back without the label Claude Code puts around it', () => {
  const user = (content: string) => parseClaudeLine({ type: 'user', message: { role: 'user', content } } as never).items[0]!.text
  const sent = 'Which number?\n\n[Image attached, open this file to see it: /x/images/img_00000000000000000000.jpg]'
  expect(user(`<pasted_content id="77bf">\n${sent}\n</pasted_content id="77bf">`)).toBe(sent)
  const partly = 'look: <pasted_content id="77bf">\na\n</pasted_content id="77bf">'
  expect(user(partly)).toBe(partly)
})

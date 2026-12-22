import { describe, expect, it } from 'vitest'
import { repoSource } from '../src/lib/repoSource.ts'

describe('repoSource', () => {
  it('reads owner/repo, github links and git URLs', () => {
    expect(repoSource('Vibiz-ai/thelastapi')).toEqual({ url: 'https://github.com/Vibiz-ai/thelastapi.git', name: 'thelastapi' })
    expect(repoSource(' https://github.com/Vibiz-ai/principia/tree/v2 ')).toEqual({ url: 'https://github.com/Vibiz-ai/principia.git', name: 'principia' })
    expect(repoSource('github.com/a/b.git')).toEqual({ url: 'https://github.com/a/b.git', name: 'b' })
    expect(repoSource('git@gitlab.com:x/y.git')).toEqual({ url: 'git@gitlab.com:x/y.git', name: 'y' })
  })
  it('refuses what it cannot clone', () => {
    expect(repoSource('')).toBeNull()
    expect(repoSource('thelastapi')).toBeNull()
    expect(repoSource('/home/me/x')).toBeNull()
  })
})

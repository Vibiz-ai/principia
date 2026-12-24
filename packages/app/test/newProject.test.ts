import type { GitHubRepo } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { offers, projectNamedIn, repoName } from '../src/lib/newProject.ts'

const r = (fullName: string, description: string | null = null): GitHubRepo => ({ fullName, url: `https://github.com/${fullName}.git`, description, private: true, pushedAt: null, projectId: null })
const repos = [r('Vibiz-ai/vibiz', 'thelastapi'), r('lausuarez02/papeleoya'), r('Vibiz-ai/principia')]

describe('new project offers', () => {
  it('lists every repo when nothing is typed', () => {
    expect(offers(repos, '').map((o) => o.kind)).toEqual(['repo', 'repo', 'repo'])
  })
  it('filters by words in the name or description, and offers an empty project with that name', () => {
    const o = offers(repos, 'lastapi')
    expect(o).toEqual([{ kind: 'repo', repo: repos[0] }, { kind: 'empty', name: 'lastapi' }])
  })
  it('offers to clone a typed repo that is not in the list, and no duplicate when it is', () => {
    expect(offers(repos, 'someone/else')).toEqual([{ kind: 'clone', url: 'https://github.com/someone/else.git', name: 'else' }])
    expect(offers(repos, 'Vibiz-ai/principia').map((o) => o.kind)).toEqual(['repo'])
  })
  it('names a project after the repo part', () => {
    expect(repoName('Vibiz-ai/principia')).toBe('principia')
  })
})

describe('projectNamedIn', () => {
  const ps = [
    { id: 'a', name: 'Papeleoya', repoUrl: 'https://github.com/lausuarez02/papeleoya.git' },
    { id: 'b', name: 'Vibiz stack', repoUrl: 'https://github.com/Vibiz-ai/vibiz-stack.git' },
    { id: 'c', name: 'Principia', repoUrl: null },
  ]
  it('finds the one project the task names, by name or repo', () => {
    expect(projectNamedIn('Check the Vibiz stack repo for /live', ps)?.id).toBe('b')
    expect(projectNamedIn('fix vibiz-stack feed', ps)?.id).toBe('b')
    expect(projectNamedIn('in Principia, add a button', ps)?.id).toBe('c')
  })
  it('stays out when none or several are named, or only part of a word matches', () => {
    expect(projectNamedIn('check the numbers', ps)).toBeNull()
    expect(projectNamedIn('papeleoya and principia', ps)).toBeNull()
    expect(projectNamedIn('principiaX', ps)).toBeNull()
  })
})

import { execFile } from 'node:child_process'
import { PrincipiaError } from '@principia/protocol'

/** Runs git; failures become PrincipiaError with git's own message (no env is ever passed in argv). */
export function git(args: string[], cwd: string, timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
      if (err) reject(new PrincipiaError('conflict', `git ${args[0]} failed: ${String(stderr || err.message).trim().slice(0, 2000)}`))
      else resolve(String(stdout))
    })
  })
}

export async function isGitRepo(path: string): Promise<boolean> {
  try {
    return (await git(['rev-parse', '--is-inside-work-tree'], path, 10_000)).trim() === 'true'
  } catch {
    return false
  }
}

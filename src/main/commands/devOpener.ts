/**
 * QA only: `open-url` on a dev build started with HIVE_DEV_OPEN_URL_LOG=<file> appends the link to that file instead
 * of opening the founder's default browser (QA never opens real tabs). Never in a packaged app.
 */
import fs from 'node:fs'

export function devOpener(env: NodeJS.ProcessEnv, packaged: boolean): ((url: string) => Promise<void>) | null {
  const file = env.HIVE_DEV_OPEN_URL_LOG?.trim()
  if (packaged || !file) return null
  return async (url) => {
    fs.appendFileSync(file, `${url}\n`, { mode: 0o600 })
  }
}

// copies the built app to /Applications/Principia 2.app (never touches v1's Principia.app)
import { cpSync, existsSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const src = 'release/mac-arm64/Principia 2.app'
const dst = '/Applications/Principia 2.app'
if (!existsSync(src)) throw new Error(`${src} missing: run pnpm dist`)
try { execFileSync('osascript', ['-e', 'quit app "Principia 2"']) } catch {}
rmSync(dst, { recursive: true, force: true })
cpSync(src, dst, { recursive: true, verbatimSymlinks: true })
console.log(`installed ${dst}`)

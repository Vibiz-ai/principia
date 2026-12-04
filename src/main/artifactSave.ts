/**
 * CLI-FIRST.md §12.5: files the command layer makes (a browser PDF or download, a simulator screenshot or recording)
 * go into the business's artifacts: the folder of the caller's own chat or run when it belongs to that business, else
 * the business's own folder (`<artifacts>/co_…/`). Indexed at once with the business stamped, so the row never
 * waits for the watcher (or lands in General by mistake). No Electron import.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Artifact } from '../shared/types'
import { isInside } from './pathGuard'
import { safeDownloadName, uniquePath } from './browser/policy'

const OWNER_RE = /^(s|r|co)_[A-Za-z0-9_-]+$/

export interface ArtifactSink {
  root: string
  /** the business of a session or run (undefined: none) */
  companyOf(kind: 'session' | 'run', id: string): string | undefined
  index(abs: string, companyId: string): Artifact | null
}

/** The folder under the artifacts root: the chat or run when it is this business's, else the business's own. */
export function ownerFolder(sink: Pick<ArtifactSink, 'companyOf'>, companyId: string, owner: { sessionId?: string | null; runId?: string | null }): string {
  if (owner.sessionId && sink.companyOf('session', owner.sessionId) === companyId) return owner.sessionId
  if (owner.runId && sink.companyOf('run', owner.runId) === companyId) return owner.runId
  return companyId
}

/** The chat or run a browser scope belongs to (pane:<session>, run:<run>); task and Forum tabs have none. */
export function ownerOfScope(scope: string): { sessionId?: string; runId?: string } {
  const m = /^(pane|run):(.+)$/.exec(scope)
  if (!m) return {}
  return m[1] === 'pane' ? { sessionId: m[2] } : { runId: m[2] }
}

export function saveArtifact(sink: ArtifactSink, o: { companyId: string; folder: string; sub?: string; name: string; data: Buffer }): { path: string; id: string | null } {
  if (!OWNER_RE.test(o.folder)) throw new Error(`Bad artifacts folder ${o.folder}`)
  const dir = path.join(sink.root, o.folder, ...(o.sub ? [o.sub] : []))
  if (!isInside(dir, sink.root)) throw new Error('Outside the artifacts folder')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = uniquePath(dir, safeDownloadName(o.name), fs.existsSync)
  fs.writeFileSync(file, o.data, { mode: 0o600 })
  const a = sink.index(file, o.companyId)
  return { path: file, id: a?.id ?? null }
}

/** A path for a file another tool writes (simctl): reserved in the right folder, indexed by the caller afterwards. */
export function artifactPath(sink: Pick<ArtifactSink, 'root'>, o: { folder: string; sub?: string; name: string }): string {
  if (!OWNER_RE.test(o.folder)) throw new Error(`Bad artifacts folder ${o.folder}`)
  const dir = path.join(sink.root, o.folder, ...(o.sub ? [o.sub] : []))
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return uniquePath(dir, safeDownloadName(o.name), fs.existsSync)
}

/** Names that hold keys or sign-ins: never put into a web page, wherever they are. */
const SECRET_NAME = /^(\.env(\..*)?|.*\.(pem|key|p8|p12|pfx|keychain|keychain-db|kdbx)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\.json)?|.*token.*\.json|.*\.token|\.netrc|\.npmrc|\.pypirc)$/i

/**
 * A file an agent may put into a page (browser upload): a real file, under one of the business's roots (its
 * artifacts, its folder, its projects), no hidden folder on the way and no key-like name. null = allowed.
 */
export function uploadRefusal(file: string, roots: readonly string[], ownsInRoot: (real: string) => boolean = () => true): string | null {
  if (!path.isAbsolute(file)) return `${file}: give an absolute path.`
  let real: string
  try {
    real = fs.realpathSync(file)
  } catch {
    return `${file} does not exist.`
  }
  let st: fs.Stats
  try {
    st = fs.statSync(real)
  } catch {
    return `${file} cannot be read.`
  }
  if (!st.isFile()) return `${file} is not a file.`
  if (st.size > 100 * 1024 * 1024) return `${file} is over 100 MB.`
  const realRoots = roots.flatMap((r) => {
    try {
      return [fs.realpathSync(r)]
    } catch {
      return []
    }
  })
  const root = realRoots.find((r) => isInside(real, r))
  if (!root) return `${file} is outside this business's artifacts, folder and projects; copy it into the business's artifacts first.`
  const rel = path.relative(root, real)
  if (rel.split(path.sep).some((seg) => seg.startsWith('.') && seg !== '.')) return `${file} is in a hidden folder or is a hidden file; it is not uploaded.`
  if (SECRET_NAME.test(path.basename(real))) return `${path.basename(real)} looks like a key or a sign-in; it is never uploaded.`
  if (!ownsInRoot(real)) return `${file} is another business's artifact (or not one); it is not uploaded.`
  return null
}

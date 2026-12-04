/**
 * Artifacts indexer (CONTRACT §7): one native recursive fs.watch on <userData>/artifacts + full rescans.
 *
 * Not chokidar: v4+ has no fsevents, so it opens one fs.watch per directory. On macOS libuv rebuilds a single shared
 * FSEvents stream on the main thread for every watcher added or closed, so a few thousand artifact folders pinned the
 * main process at 100% CPU, froze the window, grew memory without bound and ran the process out of file descriptors
 * (EMFILE for every other watcher). One recursive watch is one FSEvents stream, whatever the tree size.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Artifact, Id } from '../shared/types'
import { ownerOfArtifactDir } from '../shared/ids'
import type { Store } from './db/store'
import { classify, isIgnoredRel } from './artifactKinds'
import { isInside } from './pathGuard'

const MAX_DEPTH = 8
const MAX_FILES_PER_SCAN = 20000
/** A path is handled once no event has named it for this long (stands in for chokidar's awaitWriteFinish). */
const SETTLE_MS = 300

export interface IndexerEvents {
  added(a: Artifact): void
  removed(id: Id): void
}

export class ArtifactIndexer {
  private watcher: fs.FSWatcher | null = null
  private pending = new Map<string, NodeJS.Timeout>()
  constructor(
    private root: string,
    private store: Store,
    private events: IndexerEvents,
    private onRemovedFile: (a: Artifact) => void = () => {}
  ) {}

  /**
   * Index (or refresh) one file. Returns the artifact, or null if ignored / not a file. A file in a business's own
   * folder (`<root>/co_…/`, where commands put what they make for a caller with no chat or run: CLI-FIRST.md §12.5)
   * belongs to that business; `companyId` says it outright.
   */
  indexFile(abs: string, companyId?: string): Artifact | null {
    const rel = path.relative(this.root, abs)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || isIgnoredRel(rel)) return null
    const segs = rel.split(path.sep)
    if (segs.length < 2) return null // files directly in the artifacts root have no owner
    let st: fs.Stats
    try {
      st = fs.statSync(abs)
    } catch {
      return null
    }
    if (!st.isFile()) return null
    const owner = ownerOfArtifactDir(segs[0])
    const company = companyId ?? (/^co_[A-Za-z0-9_-]+$/.test(segs[0]!) ? segs[0] : undefined)
    const { kind, mime } = classify(abs)
    const res = this.store.upsertArtifact({
      ...(company ? { companyId: company } : {}),
      runId: owner.runId,
      sessionId: owner.sessionId,
      path: abs,
      relPath: segs.join('/'),
      name: path.basename(abs),
      kind,
      mime,
      bytes: st.size,
      mtime: st.mtime.toISOString()
    })
    if (res.changed) this.events.added(res.artifact)
    return res.artifact
  }

  removeFile(abs: string): void {
    const a = this.store.getArtifactByPath(abs)
    if (!a) return
    this.store.deleteArtifact(a.id)
    this.onRemovedFile(a)
    this.events.removed(a.id)
  }

  /** Full rescan of a directory under the root (run end, session exit, boot). Adds new files, drops vanished rows. */
  rescan(dir: string = this.root): { added: number; removed: number } {
    if (!isInside(dir, this.root)) return { added: 0, removed: 0 }
    const seen = new Set<string>()
    let added = 0
    let count = 0
    const walk = (d: string, depth: number) => {
      if (depth > MAX_DEPTH || count > MAX_FILES_PER_SCAN) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(d, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue
        const abs = path.join(d, e.name)
        if (e.isDirectory()) walk(abs, depth + 1)
        else if (e.isFile()) {
          count++
          const before = this.store.getArtifactByPath(abs)
          const a = this.indexFile(abs)
          if (a) {
            seen.add(abs)
            if (!before) added++
          }
        }
      }
    }
    walk(dir, 0)
    let removed = 0
    const existing = dir === this.root ? this.store.listArtifacts({ limit: 5000 }) : this.store.artifactsUnder(dir)
    for (const a of existing) {
      if (!seen.has(a.path) && !fs.existsSync(a.path)) {
        this.removeFile(a.path)
        removed++
      }
    }
    return { added, removed }
  }

  start(): void {
    if (this.watcher) return
    try {
      this.watcher = fs.watch(this.root, { recursive: true, persistent: false }, (_ev, name) => {
        if (typeof name === 'string' && name) this.onEvent(path.join(this.root, name))
      })
    } catch {
      this.watcher = null // root missing or watch unavailable -> rescans on run end still keep the index right
      return
    }
    this.watcher.on('error', () => {
      // keep the app up; rescans on run end, session exit and boot still keep the index right
      this.watcher?.close()
      this.watcher = null
    })
  }

  /** Raw event entry point (tests inject events here). Debounced per path, then reconciled against the disk. */
  onEvent(abs: string): void {
    const rel = path.relative(this.root, abs)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || isIgnoredRel(rel)) return
    if (rel.split(path.sep).length > MAX_DEPTH + 1) return
    const prev = this.pending.get(abs)
    if (prev) clearTimeout(prev)
    const t = setTimeout(() => {
      this.pending.delete(abs)
      this.settle(abs)
    }, SETTLE_MS)
    t.unref?.()
    this.pending.set(abs, t)
  }

  /** Brings the index in line with what is at `abs` now: a file is (re)indexed, a vanished file or folder is dropped. */
  settle(abs: string): void {
    let st: fs.Stats | null
    try {
      st = fs.statSync(abs)
    } catch {
      st = null
    }
    if (st?.isFile()) {
      this.indexFile(abs)
    } else if (!st) {
      this.removeFile(abs)
      for (const a of this.store.artifactsUnder(abs)) this.removeFile(a.path)
    }
    // a directory event: its files send their own events
  }

  async stop(): Promise<void> {
    this.watcher?.close()
    this.watcher = null
    for (const t of this.pending.values()) clearTimeout(t)
    this.pending.clear()
  }
}

/**
 * The session reader's worker thread (session-sync.ts): parsing a few GB of JSONL never runs on the main process's
 * thread, so the window and the page's synchronous IPC (the Keychain store) stay responsive.
 *
 * In: workerData (WorkerStart). Out: {t:'batch', items} and then it waits for {t:'next'}; {t:'done'} or {t:'error'}.
 * The main process loads it with `eval` from the bundled out/session-worker.cjs (it lives inside app.asar).
 */
import { parentPort, workerData } from 'node:worker_threads'
import { listSessionFiles, parseSessionFile, repoOf } from '@principia/server/sessions'
import { batches, changedDigests, loadMemo, saveMemo, type WorkerMsg, type WorkerStart } from './session-sync.ts'

const port = parentPort
if (port) {
  const w = workerData as WorkerStart
  let resume: (() => void) | null = null
  port.on('message', (m: { t?: string }) => {
    if (m?.t === 'next') {
      const r = resume
      resume = null
      r?.()
    }
  })
  const memo = loadMemo(w.memoFile)
  const save = () => {
    try {
      saveMemo(w.memoFile, memo)
    } catch {
      // best effort: the next sync parses again
    }
  }
  void (async () => {
    const files = await listSessionFiles({ claudeProjectsDir: w.claudeProjectsDir, codexHome: w.codexHome })
    const src = changedDigests({
      files,
      memo,
      held: w.held,
      parse: parseSessionFile,
      repoOf: (cwd) => (w.gitBin ? repoOf(cwd, w.gitBin) : Promise.resolve(null)),
      exclude: w.exclude,
    })
    for await (const items of batches(src)) {
      save()
      port.postMessage({ t: 'batch', items } satisfies WorkerMsg)
      await new Promise<void>((r) => (resume = r))
    }
    save()
    port.postMessage({ t: 'done', files: files.length } satisfies WorkerMsg)
  })().catch((e: unknown) => {
    save()
    port.postMessage({ t: 'error', message: e instanceof Error ? e.message : String(e) } satisfies WorkerMsg)
  })
}

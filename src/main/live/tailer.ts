/**
 * JSONL tailer for <liveDir>/events.jsonl (docs/LIVE.md §5). fs.watch on the file plus a 500 ms poll fallback.
 * Reads from the saved byte offset, keeps a partial last line until the next read, skips blank lines, drops (and logs
 * once) non-JSON lines. No Electron imports.
 */
import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

export interface TailerOptions {
  pollMs?: number
  /** start this many bytes before the end of a file that is already longer (its first, partial line is dropped) */
  backlog?: number
  /** CLI-FIRST.md §13.3: start at the current end (a reattached session's lines from before are not read again) */
  fromEnd?: boolean
  /**
   * CLI-FIRST.md §13.3: start at this byte offset (the end of the last whole line an earlier app read; what its hooks
   * wrote while the app was away is read now). Ignored when it is not a line start of the file (then fromEnd).
   */
  fromOffset?: number | null
  /** After lines were read: the byte offset just past the last whole line read (where a later tail goes on from). */
  onRead?(lineEnd: number): void
  onLine(line: unknown): void
  onBadLine?(text: string): void
}

export class JsonlTailer {
  private offset = 0
  private partial = ''
  private watcher: fs.FSWatcher | null = null
  private timer: NodeJS.Timeout | null = null
  private closed = false
  private warned = false
  private reading = false
  private decoder = new StringDecoder('utf8')
  private skipFirst = false

  constructor(
    readonly file: string,
    private opts: TailerOptions
  ) {}

  start(): void {
    const from = this.opts.fromOffset
    if (from != null && this.offset === 0 && Number.isSafeInteger(from) && from > 0 && lineStartAt(this.file, from)) this.offset = from
    else if (this.opts.fromEnd && this.offset === 0) {
      try {
        this.offset = fs.statSync(this.file).size
      } catch {
        /* not there yet */
      }
    }
    const max = this.opts.backlog
    if (max !== undefined && this.offset === 0) {
      try {
        const size = fs.statSync(this.file).size
        if (size > max) {
          this.offset = size - max
          this.skipFirst = true
        }
      } catch {
        /* not there yet: read it from the start when it comes */
      }
    }
    this.attachWatcher()
    this.timer = setInterval(() => this.read(), this.opts.pollMs ?? 500)
    this.timer.unref?.()
    this.read()
  }

  private attachWatcher(): void {
    if (this.watcher || this.closed) return
    try {
      this.watcher = fs.watch(this.file, { persistent: false }, () => this.read())
      this.watcher.on('error', () => {
        this.watcher?.close()
        this.watcher = null
      })
    } catch {
      this.watcher = null // file not created yet: the poll picks it up and retries the watch
    }
  }

  /** Reads whatever was appended since the last read. Sync; safe to call any time. */
  read(): void {
    if (this.closed || this.reading) return
    this.reading = true
    try {
      let fd: number
      try {
        fd = fs.openSync(this.file, 'r')
      } catch {
        return
      }
      try {
        const size = fs.fstatSync(fd).size
        if (size < this.offset) {
          // truncated / replaced: start over
          this.offset = 0
          this.partial = ''
          this.skipFirst = false
          this.decoder = new StringDecoder('utf8')
        }
        if (size === this.offset) return
        const buf = Buffer.alloc(size - this.offset)
        const at = this.offset
        const n = fs.readSync(fd, buf, 0, buf.length, at)
        this.offset += n
        this.consume(this.decoder.write(buf.subarray(0, n)))
        const nl = buf.subarray(0, n).lastIndexOf(0x0a)
        if (nl >= 0) {
          try {
            this.opts.onRead?.(at + nl + 1)
          } catch {
            /* never stops the tail */
          }
        }
      } finally {
        fs.closeSync(fd)
      }
      if (!this.watcher) this.attachWatcher()
    } finally {
      this.reading = false
    }
  }

  private consume(text: string): void {
    const all = this.partial + text
    const lines = all.split('\n')
    this.partial = lines.pop() ?? ''
    // a backlog start lands mid-line: that first piece is never a whole record
    if (this.skipFirst && lines.length) {
      lines.shift()
      this.skipFirst = false
    }
    for (const raw of lines) {
      const t = raw.trim()
      if (!t) continue
      let v: unknown
      try {
        v = JSON.parse(t)
      } catch {
        if (!this.warned) {
          this.warned = true
          this.opts.onBadLine?.(t.slice(0, 200))
        }
        continue
      }
      try {
        this.opts.onLine(v)
      } catch {
        /* a consumer error never stops the tail */
      }
    }
  }

  close(): void {
    if (this.closed) return
    this.read()
    this.closed = true
    this.watcher?.close()
    this.watcher = null
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

/** True when `at` is the start of a line of `file` (its byte before is a newline) and within the file. */
function lineStartAt(file: string, at: number): boolean {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    if (fs.fstatSync(fd).size < at) return false
    const b = Buffer.alloc(1)
    return fs.readSync(fd, b, 0, 1, at - 1) === 1 && b[0] === 0x0a
  } catch {
    return false
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

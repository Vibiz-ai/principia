/**
 * A process's output ring (ported from v1 src/daemon/ring.ts). Offsets are monotonic over the process's whole life
 * (UTF-16 code units, ~bytes for ASCII): a client that saw output up to offset N asks for "since N" and gets exactly
 * the rest, or, when the ring dropped part of it, everything still kept (from `start`).
 */
export class Ring {
  private chunks: string[] = []
  private size = 0
  /** offset of the first code unit still kept */
  private first = 0
  readonly cap: number

  constructor(cap: number) {
    this.cap = cap
  }

  append(s: string): void {
    if (!s) return
    this.chunks.push(s)
    this.size += s.length
    if (this.size > this.cap) this.trim()
  }

  private trim(): void {
    let over = this.size - this.cap
    while (over > 0 && this.chunks.length) {
      const c = this.chunks[0]!
      if (c.length <= over) {
        this.chunks.shift()
        this.size -= c.length
        this.first += c.length
        over -= c.length
      } else {
        this.chunks[0] = c.slice(over)
        this.size -= over
        this.first += over
        over = 0
      }
    }
  }

  /** [start, end) of what is kept */
  get start(): number {
    return this.first
  }
  get end(): number {
    return this.first + this.size
  }

  /** What was written from `from` on (clamped to what is kept), at most `max` units of it. */
  since(from = 0, max = Infinity): { start: number; data: string } {
    const at = Math.max(this.first, Math.min(from, this.end))
    if (at === this.end) return { start: at, data: '' }
    if (this.chunks.length > 1) this.chunks = [this.chunks.join('')]
    const off = at - this.first
    const n = Number.isFinite(max) && max > 0 ? Math.floor(max) : Infinity
    return { start: at, data: (this.chunks[0] ?? '').slice(off, n === Infinity ? undefined : off + n) }
  }
}

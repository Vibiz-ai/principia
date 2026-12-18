/**
 * A small read-only terminal screen: enough VT100/xterm to show what claude/codex draw (text, CR/LF, cursor moves,
 * erase line/screen, alternate screen), with colors and modes dropped. The phone only views; the server's PTY size
 * is not sent over the protocol, so the screen is wide and long lines are scrolled sideways, not wrapped.
 */
const ESC = '\x1b'

type ParseState = 'text' | 'esc' | 'csi' | 'osc' | 'osc_esc' | 'esc_skip'

export class Screen {
  readonly cols: number
  readonly rows: number
  private grid: string[][]
  private scrollback: string[] = []
  private readonly maxScrollback: number
  private row = 0
  private col = 0
  private saved = { row: 0, col: 0 }
  private state: ParseState = 'text'
  private csi = ''
  /** bumps on every write, for cheap re-render checks */
  version = 0

  constructor(opts: { cols?: number; rows?: number; maxScrollback?: number } = {}) {
    this.cols = opts.cols ?? 200
    this.rows = opts.rows ?? 50
    this.maxScrollback = opts.maxScrollback ?? 2000
    this.grid = Array.from({ length: this.rows }, () => this.blank())
  }

  private blank(): string[] {
    return new Array<string>(this.cols).fill(' ')
  }

  write(data: string): void {
    this.version++
    for (const ch of data) {
      switch (this.state) {
        case 'text':
          this.text(ch)
          break
        case 'esc':
          if (ch === '[') {
            this.state = 'csi'
            this.csi = ''
          } else if (ch === ']') this.state = 'osc'
          else if (ch === '(' || ch === ')' || ch === '#') this.state = 'esc_skip'
          else {
            if (ch === '7') this.saved = { row: this.row, col: this.col }
            else if (ch === '8') ({ row: this.row, col: this.col } = this.saved)
            else if (ch === 'M') this.row = Math.max(0, this.row - 1)
            else if (ch === 'c') this.clearAll()
            this.state = 'text'
          }
          break
        case 'esc_skip':
          this.state = 'text'
          break
        case 'csi': {
          const code = ch.charCodeAt(0)
          if (code >= 0x40 && code <= 0x7e) {
            this.runCsi(this.csi, ch)
            this.state = 'text'
          } else if (this.csi.length < 64) this.csi += ch
          else this.state = 'text'
          break
        }
        case 'osc':
          if (ch === '\x07') this.state = 'text'
          else if (ch === ESC) this.state = 'osc_esc'
          break
        case 'osc_esc':
          this.state = ch === '\\' ? 'text' : 'osc'
          break
      }
    }
  }

  private text(ch: string): void {
    switch (ch) {
      case ESC:
        this.state = 'esc'
        return
      case '\r':
        this.col = 0
        return
      case '\n':
        this.lineFeed()
        return
      case '\b':
        this.col = Math.max(0, this.col - 1)
        return
      case '\t':
        this.col = Math.min(this.cols - 1, (Math.floor(this.col / 8) + 1) * 8)
        return
      default:
        if (ch < ' ' || ch === '\x7f') return
        if (this.col >= this.cols) {
          this.col = 0
          this.lineFeed()
        }
        this.grid[this.row]![this.col++] = ch
    }
  }

  private lineFeed(): void {
    if (this.row < this.rows - 1) {
      this.row++
      return
    }
    const top = this.grid.shift()!
    this.scrollback.push(trimLine(top))
    if (this.scrollback.length > this.maxScrollback) this.scrollback.splice(0, this.scrollback.length - this.maxScrollback)
    this.grid.push(this.blank())
  }

  private clearAll(): void {
    this.grid = Array.from({ length: this.rows }, () => this.blank())
    this.row = 0
    this.col = 0
  }

  private runCsi(raw: string, final: string): void {
    const priv = raw.startsWith('?')
    const params = (priv ? raw.slice(1) : raw).split(';').map((p) => (p === '' ? NaN : Number.parseInt(p, 10)))
    const n = (i: number, d: number) => {
      const v = params[i]
      return v === undefined || Number.isNaN(v) ? d : v
    }
    const clampRow = (r: number) => Math.max(0, Math.min(this.rows - 1, r))
    const clampCol = (c: number) => Math.max(0, Math.min(this.cols - 1, c))
    if (priv) {
      // alternate screen on/off: start from a clean screen either way
      if ((final === 'h' || final === 'l') && [47, 1047, 1049].includes(n(0, 0))) this.clearAll()
      return
    }
    switch (final) {
      case 'A':
        this.row = clampRow(this.row - Math.max(1, n(0, 1)))
        return
      case 'B':
        this.row = clampRow(this.row + Math.max(1, n(0, 1)))
        return
      case 'C':
        this.col = clampCol(this.col + Math.max(1, n(0, 1)))
        return
      case 'D':
        this.col = clampCol(this.col - Math.max(1, n(0, 1)))
        return
      case 'E':
        this.row = clampRow(this.row + Math.max(1, n(0, 1)))
        this.col = 0
        return
      case 'F':
        this.row = clampRow(this.row - Math.max(1, n(0, 1)))
        this.col = 0
        return
      case 'G':
        this.col = clampCol(n(0, 1) - 1)
        return
      case 'd':
        this.row = clampRow(n(0, 1) - 1)
        return
      case 'H':
      case 'f':
        this.row = clampRow(n(0, 1) - 1)
        this.col = clampCol(n(1, 1) - 1)
        return
      case 'J': {
        const mode = n(0, 0)
        if (mode === 2 || mode === 3) {
          for (let r = 0; r < this.rows; r++) this.grid[r] = this.blank()
          if (mode === 3) this.scrollback = []
        } else if (mode === 0) {
          this.eraseLine(this.row, this.col, this.cols)
          for (let r = this.row + 1; r < this.rows; r++) this.grid[r] = this.blank()
        } else if (mode === 1) {
          for (let r = 0; r < this.row; r++) this.grid[r] = this.blank()
          this.eraseLine(this.row, 0, this.col + 1)
        }
        return
      }
      case 'K': {
        const mode = n(0, 0)
        if (mode === 0) this.eraseLine(this.row, this.col, this.cols)
        else if (mode === 1) this.eraseLine(this.row, 0, this.col + 1)
        else this.eraseLine(this.row, 0, this.cols)
        return
      }
      case 's':
        this.saved = { row: this.row, col: this.col }
        return
      case 'u':
        ;({ row: this.row, col: this.col } = this.saved)
        return
      default:
        return // SGR (m) and everything else: dropped
    }
  }

  private eraseLine(row: number, from: number, to: number): void {
    const line = this.grid[row]!
    for (let c = Math.max(0, from); c < Math.min(this.cols, to); c++) line[c] = ' '
  }

  /** Scrollback plus screen, trailing blanks and trailing empty lines removed. */
  lines(): string[] {
    const all = [...this.scrollback, ...this.grid.map(trimLine)]
    let end = all.length
    while (end > 0 && all[end - 1] === '') end--
    return all.slice(0, end)
  }

  toString(): string {
    return this.lines().join('\n')
  }
}

function trimLine(cells: string[]): string {
  return cells.join('').replace(/\s+$/, '')
}

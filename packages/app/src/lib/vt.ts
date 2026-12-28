/**
 * A small read-only terminal screen: enough VT100/xterm to show what claude/codex draw (text, CR/LF, cursor moves,
 * erase line/screen, alternate screen) in its colors, bold and dim. Other modes are dropped.
 */
const ESC = '\x1b'

/** How a run of text looks: its color and background (null: the terminal's own), bold, dim, swapped with the background. */
export interface Style {
  color: string | null
  bg: string | null
  bold: boolean
  dim: boolean
  inverse: boolean
}
export interface Run extends Style {
  text: string
}
const PLAIN: Style = { color: null, bg: null, bold: false, dim: false, inverse: false }
const BASIC = ['#5c6669', '#e3868f', '#a7c1b0', '#d8c48a', '#8fb0d8', '#c3a3d4', '#8cc4c4', '#cdd4d6', '#7d888c', '#f0a0a8', '#bcd8c6', '#ead9a4', '#aac8ec', '#d9bce8', '#a8dcdc', '#ffffff']
const hex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0')

/** Too dark to read on the terminal's own black (a CLI set up for a light terminal). */
export function tooDark(color: string): boolean {
  const n = Number.parseInt(color.slice(1), 16)
  return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) < 60
}

/** One of the 256 colors. */
function indexed(n: number): string | null {
  if (!(n >= 0 && n <= 255)) return null
  if (n < 16) return BASIC[n]!
  if (n > 231) return `#${hex(8 + (n - 232) * 10).repeat(3)}`
  const c = n - 16
  const level = (v: number) => hex(v === 0 ? 0 : 55 + v * 40)
  return `#${level(Math.floor(c / 36))}${level(Math.floor(c / 6) % 6)}${level(c % 6)}`
}

type ParseState = 'text' | 'esc' | 'csi' | 'osc' | 'osc_esc' | 'esc_skip'

export class Screen {
  readonly cols: number
  readonly rows: number
  private grid: string[][]
  /** the look of each cell of the grid (undefined: plain) */
  private looks: Array<Array<Style | undefined>>
  private look: Style = PLAIN
  private scrollback: Array<{ text: string; runs: Run[] }> = []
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
    this.looks = this.grid.map(() => [])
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
        this.looks[this.row]![this.col] = this.look === PLAIN ? undefined : this.look
        this.grid[this.row]![this.col++] = ch
    }
  }

  private lineFeed(): void {
    if (this.row < this.rows - 1) {
      this.row++
      return
    }
    const top = this.grid.shift()!
    this.scrollback.push({ text: trimLine(top), runs: runsOf(top, this.looks.shift()!) })
    if (this.scrollback.length > this.maxScrollback) this.scrollback.splice(0, this.scrollback.length - this.maxScrollback)
    this.grid.push(this.blank())
    this.looks.push([])
  }

  private clearAll(): void {
    this.grid = Array.from({ length: this.rows }, () => this.blank())
    this.looks = this.grid.map(() => [])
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
          for (let r = 0; r < this.rows; r++) this.wipe(r)
          if (mode === 3) this.scrollback = []
        } else if (mode === 0) {
          this.eraseLine(this.row, this.col, this.cols)
          for (let r = this.row + 1; r < this.rows; r++) this.wipe(r)
        } else if (mode === 1) {
          for (let r = 0; r < this.row; r++) this.wipe(r)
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
      case 'm':
        // '>' and friends are keyboard modes, not colors
        if (!/[<=>?]/.test(raw)) this.sgr(raw.split(/[;:]/).map((p) => (p === '' ? 0 : Number.parseInt(p, 10))))
        return
      default:
        return // everything else: dropped
    }
  }

  private sgr(p: number[]): void {
    const s = { ...this.look }
    for (let i = 0; i < p.length; i++) {
      const c = p[i]!
      if (c === 0) Object.assign(s, PLAIN)
      else if (c === 1) s.bold = true
      else if (c === 2) s.dim = true
      else if (c === 22) s.bold = s.dim = false
      else if (c === 7) s.inverse = true
      else if (c === 27) s.inverse = false
      else if (c >= 30 && c <= 37) s.color = BASIC[c - 30]!
      else if (c >= 90 && c <= 97) s.color = BASIC[c - 82]!
      else if (c === 39) s.color = null
      else if (c >= 40 && c <= 47) s.bg = BASIC[c - 40]!
      else if (c >= 100 && c <= 107) s.bg = BASIC[c - 92]!
      else if (c === 49) s.bg = null
      else if (c === 38 || c === 48) {
        const color = p[i + 1] === 5 ? indexed(p[i + 2]!) : p[i + 1] === 2 ? `#${hex(p[i + 2] ?? 0)}${hex(p[i + 3] ?? 0)}${hex(p[i + 4] ?? 0)}` : null
        if (c === 38) s.color = color
        else s.bg = color
        i += p[i + 1] === 5 ? 2 : p[i + 1] === 2 ? 4 : 0
      }
    }
    this.look = s.color || s.bg || s.bold || s.dim || s.inverse ? s : PLAIN
  }

  private wipe(r: number): void {
    this.grid[r] = this.blank()
    this.looks[r] = []
  }

  private eraseLine(row: number, from: number, to: number): void {
    const line = this.grid[row]!
    const looks = this.looks[row]!
    for (let c = Math.max(0, from); c < Math.min(this.cols, to); c++) {
      line[c] = ' '
      looks[c] = undefined
    }
  }

  /** Scrollback plus screen, trailing blanks and trailing empty lines removed. */
  lines(): string[] {
    const all = [...this.scrollback.map((l) => l.text), ...this.grid.map(trimLine)]
    let end = all.length
    while (end > 0 && all[end - 1] === '') end--
    return all.slice(0, end)
  }

  /** The last `max` lines as runs of one look each. */
  styled(max: number): Run[][] {
    const n = this.lines().length
    const all = [...this.scrollback.map((l) => () => l.runs), ...this.grid.map((g, r) => () => runsOf(g, this.looks[r]!))]
    return all.slice(Math.max(0, n - max), n).map((f) => f())
  }

  toString(): string {
    return this.lines().join('\n')
  }
}

const same = (a: Style, b: Style) => a === b || (a.color === b.color && a.bg === b.bg && a.bold === b.bold && a.dim === b.dim && a.inverse === b.inverse)

/** iOS draws these marks of Claude Code as emoji, two cells wide */
const MARKS: Record<string, string> = { '⏺': '●', '⏸': '‖', '⏵': '▸', '⏹': '■' }

function runsOf(cells: string[], looks: Array<Style | undefined>): Run[] {
  let end = cells.length
  while (end > 0 && cells[end - 1] === ' ' && !looks[end - 1]?.inverse && !looks[end - 1]?.bg) end--
  const out: Run[] = []
  for (let c = 0; c < end; c++) {
    const look = looks[c] ?? PLAIN
    const ch = MARKS[cells[c]!] ?? cells[c]!
    const last = out[out.length - 1]
    if (last && same(last, look)) last.text += ch
    else out.push({ ...look, text: ch })
  }
  return out
}

function trimLine(cells: string[]): string {
  return cells.join('').replace(/\s+$/, '')
}

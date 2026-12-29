/**
 * The Markdown agents write, as plain data the phone and the web draw their own way (no HTML anywhere). Lenient: text
 * still being written (an open code fence, half a table) already looks like what it will be.
 */
export type Inline =
  | { t: 'text' | 'code'; text: string }
  | { t: 'bold' | 'italic' | 'strike'; children: Inline[] }
  | { t: 'link'; href: string; children: Inline[] }

export type Block =
  | { t: 'p' | 'quote'; children: Inline[] }
  | { t: 'heading'; level: number; children: Inline[] }
  | { t: 'list'; items: { depth: number; marker: string; children: Inline[] }[] }
  | { t: 'code'; lang: string; text: string }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { t: 'hr' }

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/
const HEADING = /^(#{1,6})\s+(\S.*)$/
const ITEM = /^(\s*)([-*+•]|\d{1,4}[.)])\s+(.*)$/
const isRule = (line: string): boolean => /^(-{3,}|\*{3,}|_{3,})$/.test(line.replace(/\s/g, ''))

/** "Title ##" → "Title", but "C#" stays */
function headingText(s: string): string {
  const t = s.trimEnd()
  let e = t.length
  while (e > 0 && t[e - 1] === '#') e--
  return e < t.length && (e === 0 || /\s/.test(t[e - 1]!)) ? t.slice(0, e).trimEnd() : t
}

const LINK_START = /^(https?:\/\/|mailto:)./
/** longer than any address worth a link; keeps the look ahead for its end short */
const HREF_MAX = 2_000
const BARE_URL = /https?:\/\/[^\s<>()[\]"'`]+/y
const PAIRS = [
  ['**', 'bold'],
  ['__', 'bold'],
  ['~~', 'strike'],
  ['*', 'italic'],
  ['_', 'italic'],
] as const
const space = (c: string | undefined): boolean => c === undefined || /\s/.test(c)
const word = (c: string | undefined): boolean => c !== undefined && /\w/.test(c)

/**
 * One pass from left to right. Everything a marker looks ahead for is found once per text and only moves forward, so
 * time grows with the length of the text whatever it holds (it is redrawn on every line an agent writes).
 */
export function parseInline(s: string, depth = 0): Inline[] {
  if (depth > 4) return [{ t: 'text', text: s }]
  const out: Inline[] = []
  let from = 0
  let i = 0
  const push = (end: number, node: Inline) => {
    if (i > from) out.push({ t: 'text', text: s.slice(from, i) })
    out.push(node)
    i = from = end
  }
  const lists = new Map<string, { at: number[]; k: number }>()
  /** the first position >= min in a list made once; min never goes down for one key */
  const next = (key: string, min: number, make: () => number[]): number => {
    let l = lists.get(key)
    if (!l) lists.set(key, (l = { at: make(), k: 0 }))
    while (l.k < l.at.length && l.at[l.k]! < min) l.k++
    return l.at[l.k] ?? -1
  }
  const all = (needle: string): number[] => {
    const at: number[] = []
    for (let k = s.indexOf(needle); k >= 0; k = s.indexOf(needle, k + 1)) at.push(k)
    return at
  }
  const ticks = (n: number) => () => [...s.matchAll(/`+/g)].filter((m) => m[0].length === n).map((m) => m.index)
  let badBracket = -1

  const emphasis = (): boolean => {
    for (const [mark, t] of PAIRS) {
      if (!s.startsWith(mark, i)) continue
      const n = mark.length
      const before = s[i - 1]
      if (space(s[i + n]) || (mark[0] === '_' && word(before)) || (n === 1 && (word(before) || before === mark || s[i + 1] === mark))) continue
      let end: number
      if (n === 2) {
        // __init__.py is a file, not bold
        end = next(mark, i + n + 1, () => all(mark).filter((k) => !space(s[k - 1]) && !(mark === '__' && /^(\w|\.\w)/.test(s.slice(k + 2, k + 4)))))
        // ***both***: the outer pair closes last
        if (end >= 0 && s[i + n] === mark[0] && s[end + n] === mark[0]) end++
      } else {
        // one marker: the very next one closes it, on the same line
        end = next(mark, i + 1, () => all(mark))
        if (end >= 0 && (space(s[end - 1]) || word(s[end + 1]) || s[end + 1] === mark || s.slice(i, end).includes('\n'))) end = -1
      }
      if (end < 0) continue
      push(end + n, { t, children: parseInline(s.slice(i + n, end), depth + 1) })
      return true
    }
    return false
  }

  while (i < s.length) {
    const c = s[i]!
    if (c === '`') {
      let n = 1
      while (s[i + n] === '`') n++
      const end = next(`tick${n}`, i + n, ticks(n))
      if (end >= 0) push(end + n, { t: 'code', text: s.slice(i + n, end) })
      else i += n
    } else if (c === '[') {
      const end = next(']', i + 1, () => all(']'))
      if (end > i + 1 && end !== badBracket) {
        const ahead = s[end + 1] === '(' ? s.slice(end + 2, end + 2 + HREF_MAX) : ''
        const stop = ahead.search(/[\s)]/)
        if (stop > 0 && ahead[stop] === ')' && LINK_START.test(ahead) && !s.slice(i, end).includes('\n')) {
          push(end + 3 + stop, { t: 'link', href: ahead.slice(0, stop), children: parseInline(s.slice(i + 1, end), depth + 1) })
          continue
        }
        // every other [ before the same ] fails the same way
        badBracket = end
      }
      i++
    } else if (c === 'h' && (s.startsWith('https://', i) || s.startsWith('http://', i))) {
      BARE_URL.lastIndex = i
      const m = BARE_URL.exec(s)
      if (!m) {
        i++
        continue
      }
      let n = m[0].length
      while ('.,;:!?*_'.includes(m[0][n - 1]!)) n--
      const href = m[0].slice(0, n)
      push(i + n, { t: 'link', href, children: [{ t: 'text', text: href }] })
    } else if (c === '*' || c === '_' || c === '~') {
      if (emphasis()) continue
      // a run that opens nothing is plain text as a whole
      do i++
      while (s[i] === c)
    } else i++
  }
  if (from < s.length) out.push({ t: 'text', text: s.slice(from) })
  return out
}

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'))
}

const isTableRule = (line: string, columns: number): boolean => {
  const c = cells(line)
  return c.length === columns && c.every((x) => /^:?-+:?$/.test(x))
}

/** A short line that is all bold, with something below it, is a title. */
function title(b: Block): Inline[] | null {
  const only = b.t === 'p' && b.children.length === 1 ? b.children[0]! : null
  if (only?.t !== 'bold') return null
  const text = inlineText(only.children)
  return text.length <= 80 && !text.includes('\n') ? only.children : null
}

export function parseMarkdown(src: string): Block[] {
  const out = readBlocks(src)
  return out.map((b, i) => {
    const t = i < out.length - 1 ? title(b) : null
    return t ? { t: 'heading', level: 3, children: t } : b
  })
}

function readBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const out: Block[] = []
  let para: string[] = []
  const flush = () => {
    if (para.length) out.push({ t: 'p', children: parseInline(para.join('\n')) })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = FENCE.exec(line)
    if (fence) {
      flush()
      const body: string[] = []
      const close = new RegExp(`^\\s*${fence[1]![0] === '`' ? '`' : '~'}{${fence[1]!.length},}\\s*$`)
      while (++i < lines.length && !close.test(lines[i]!)) body.push(lines[i]!)
      out.push({ t: 'code', lang: fence[2] ?? '', text: body.join('\n') })
      continue
    }
    if (!line.trim()) {
      flush()
      continue
    }
    const h = HEADING.exec(line)
    if (h) {
      flush()
      out.push({ t: 'heading', level: h[1]!.length, children: parseInline(headingText(h[2]!)) })
      continue
    }
    if (line.includes('|') && lines[i + 1]?.includes('-') && isTableRule(lines[i + 1]!, cells(line).length)) {
      flush()
      const head = cells(line)
      const rows: Inline[][][] = []
      i++
      while (i + 1 < lines.length && lines[i + 1]!.includes('|') && lines[i + 1]!.trim()) {
        const c = cells(lines[++i]!)
        rows.push(head.map((_, k) => parseInline(c[k] ?? '')))
      }
      out.push({ t: 'table', head: head.map((c) => parseInline(c)), rows })
      continue
    }
    if (isRule(line)) {
      flush()
      out.push({ t: 'hr' })
      continue
    }
    if (/^\s*>/.test(line)) {
      flush()
      const q = [line]
      while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1]!)) q.push(lines[++i]!)
      out.push({ t: 'quote', children: parseInline(q.map((x) => x.replace(/^\s*>\s?/, '')).join('\n')) })
      continue
    }
    if (ITEM.test(line)) {
      flush()
      const raw: { indent: number; marker: string; text: string }[] = []
      for (; i < lines.length; i++) {
        const l = lines[i]!
        const m = ITEM.exec(l)
        if (m && !isRule(l)) raw.push({ indent: m[1]!.replace(/\t/g, '    ').length, marker: /\d/.test(m[2]!) ? m[2]!.replace(')', '.') : '•', text: m[3]! })
        // a wrapped line belongs to its item; a blank line inside a list does not end it
        else if (l.trim() && /^\s{2,}/.test(l) && !FENCE.test(l)) raw[raw.length - 1]!.text += `\n${l.trim()}`
        else if (!l.trim() && lines[i + 1] !== undefined && (ITEM.test(lines[i + 1]!) || (/^\s{2,}\S/.test(lines[i + 1]!) && !FENCE.test(lines[i + 1]!)))) continue
        else break
      }
      i--
      const levels: number[] = []
      out.push({
        t: 'list',
        items: raw.map((r) => {
          while (levels.length && r.indent < levels[levels.length - 1]!) levels.pop()
          if (!levels.length || r.indent > levels[levels.length - 1]!) levels.push(r.indent)
          return { depth: Math.min(levels.length - 1, 4), marker: r.marker, children: parseInline(r.text) }
        }),
      })
      continue
    }
    para.push(line)
  }
  flush()
  return out
}

export function inlineText(nodes: Inline[]): string {
  return nodes.map((n) => ('text' in n ? n.text : inlineText(n.children))).join('')
}

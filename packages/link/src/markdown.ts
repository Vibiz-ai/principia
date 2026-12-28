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
const HEADING = /^(#{1,6})\s+(.+?)\s*#*$/
const ITEM = /^(\s*)([-*+•]|\d{1,4}[.)])\s+(.*)$/
const HR = /^\s*([-*_])(\s*\1){2,}\s*$/
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

const INLINE =
  /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)|(https?:\/\/[^\s<>()[\]"'`]+)|\*\*(?=\S)([\s\S]*?\S)\*\*|(?<![\w_])__(?=\S)([\s\S]*?\S)__(?![\w_])|~~(?=\S)([\s\S]*?\S)~~|(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])|(?<![\w_])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w_])/g

export function parseInline(s: string, depth = 0): Inline[] {
  if (depth > 4) return [{ t: 'text', text: s }]
  const out: Inline[] = []
  let at = 0
  const text = (x: string) => x && out.push({ t: 'text', text: x })
  for (const m of s.matchAll(INLINE)) {
    text(s.slice(at, m.index))
    at = m.index + m[0].length
    const sub = (x: string) => parseInline(x, depth + 1)
    if (m[2] !== undefined) out.push({ t: 'code', text: m[2] })
    else if (m[3] !== undefined) out.push({ t: 'link', href: m[4]!, children: sub(m[3]) })
    else if (m[5] !== undefined) {
      const href = m[5].replace(/[.,;:!?*_]+$/, '')
      out.push({ t: 'link', href, children: [{ t: 'text', text: href }] })
      at = m.index + href.length
    } else if (m[6] !== undefined || m[7] !== undefined) out.push({ t: 'bold', children: sub((m[6] ?? m[7])!) })
    else if (m[8] !== undefined) out.push({ t: 'strike', children: sub(m[8]) })
    else out.push({ t: 'italic', children: sub((m[9] ?? m[10])!) })
  }
  text(s.slice(at))
  return out
}

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'))
}

export function parseMarkdown(src: string): Block[] {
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
      out.push({ t: 'heading', level: h[1]!.length, children: parseInline(h[2]!) })
      continue
    }
    if (line.includes('|') && lines[i + 1]?.includes('-') && TABLE_RULE.test(lines[i + 1]!) && cells(lines[i + 1]!).length === cells(line).length) {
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
    if (HR.test(line)) {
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
        if (m && !HR.test(l)) raw.push({ indent: m[1]!.replace(/\t/g, '    ').length, marker: /\d/.test(m[2]!) ? m[2]!.replace(')', '.') : '•', text: m[3]! })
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

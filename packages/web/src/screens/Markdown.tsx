/** An agent's text, drawn from the shared Markdown parser as React elements (never as HTML). */
import { parseMarkdown, type Block, type Inline } from '@principia/link/markdown'
import { memo, useMemo, type ReactNode } from 'react'
import { CopyButton } from './kit.tsx'

function inline(nodes: Inline[]): ReactNode {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return n.text
      case 'code':
        return <code key={i}>{n.text}</code>
      case 'bold':
        return <strong key={i}>{inline(n.children)}</strong>
      case 'italic':
        return <em key={i}>{inline(n.children)}</em>
      case 'strike':
        return <s key={i}>{inline(n.children)}</s>
      case 'link':
        return (
          <a key={i} href={n.href} target="_blank" rel="noopener noreferrer">
            {inline(n.children)}
          </a>
        )
    }
  })
}

function block(b: Block, i: number): ReactNode {
  switch (b.t) {
    case 'p':
      return <p key={i}>{inline(b.children)}</p>
    case 'quote':
      return <blockquote key={i}>{inline(b.children)}</blockquote>
    case 'heading': {
      const H = b.level <= 2 ? 'h3' : 'h4'
      return <H key={i}>{inline(b.children)}</H>
    }
    case 'hr':
      return <hr key={i} />
    case 'list':
      return (
        <ul key={i}>
          {b.items.map((it, k) => (
            <li key={k} style={{ marginLeft: it.depth * 20 }}>
              <span className="md-marker" aria-hidden={it.marker === '•'}>
                {it.marker}
              </span>
              <span>{inline(it.children)}</span>
            </li>
          ))}
        </ul>
      )
    case 'code':
      return (
        <div key={i} className="md-code">
          <div className="md-code-head">
            <span>{b.lang || 'text'}</span>
            <CopyButton text={b.text} />
          </div>
          <pre tabIndex={0}>{b.text}</pre>
        </div>
      )
    case 'table':
      return (
        <div key={i} className="md-table" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {b.head.map((c, k) => (
                  <th key={k}>{inline(c)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, k) => (
                <tr key={k}>
                  {r.map((c, j) => (
                    <td key={j}>{inline(c)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

export const Markdown = memo(function Markdown({ text, live }: { text: string; live?: boolean }) {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  return <div className={`said md${live ? ' md-live' : ''}`}>{blocks.map(block)}</div>
})

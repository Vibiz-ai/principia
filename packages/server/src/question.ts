/** The question a reply ends with ("Want me to merge it?"), or null: how a turn that needs an answer is told from one that is just done. */
export function closingQuestion(text: string | null | undefined): string | null {
  const t = (text ?? '').trimEnd()
  // inside a code block nothing is asked
  if (!t || t.endsWith('```')) return null
  const last = t.split(/\n\s*\n/).at(-1)!.split('\n').at(-1)!
  const plain = last
    .replace(/^\s*(?:[-*+>#]+|\d+[.)])\s+/, '')
    .replace(/`[^`]*`/g, (c) => c.slice(1, -1).replace(/\?/g, ''))
    .replace(/https?:\/\/\S+/g, (u) => u.replace(/\?(?=.)/g, ''))
    .replace(/\*\*|__/g, '')
    .trim()
  const end = /^[\s\S]*?\?(?=["'”’»)\]*_]*(?:\s|$))/.exec(plain)
  if (!end) return null
  // from the start of the sentence that asks
  const q = end[0].split(/(?<=[.!:…])\s+/).at(-1)!.trim()
  return q.length < 3 ? null : q.slice(0, 500)
}

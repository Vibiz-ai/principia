import { describe, expect, it } from 'vitest'
import { Screen, tooDark } from '../src/lib/vt.ts'

describe('terminal screen', () => {
  it('prints text with CR/LF and drops colors', () => {
    const s = new Screen({ cols: 20, rows: 5 })
    s.write('\x1b[1;34mhello\x1b[0m\r\nworld')
    expect(s.lines()).toEqual(['hello', 'world'])
  })
  it('handles redraws: cursor up + erase line (how ink/Claude Code repaint)', () => {
    const s = new Screen({ cols: 20, rows: 5 })
    s.write('Working.\r\nstatus 1\r\n')
    s.write('\x1b[2A\x1b[2KWorking..\r\n\x1b[2Kstatus 2\r\n')
    expect(s.lines()).toEqual(['Working..', 'status 2'])
  })
  it('keeps sequences split across chunks', () => {
    const s = new Screen({ cols: 20, rows: 5 })
    s.write('ab\x1b[')
    s.write('1Dc\x1b]0;title')
    s.write('\x07d')
    expect(s.toString()).toBe('acd')
  })
  it('scrolls into scrollback, positions absolutely, clears the screen', () => {
    const s = new Screen({ cols: 10, rows: 2 })
    s.write('1\r\n2\r\n3')
    expect(s.lines()).toEqual(['1', '2', '3'])
    s.write('\x1b[1;5HX')
    expect(s.lines()).toEqual(['1', '2   X', '3'])
    s.write('\x1b[2J')
    expect(s.lines()).toEqual(['1'])
    s.write('\x1b[?1049h')
    expect(s.lines()).toEqual(['1'])
  })
  it('wraps at the width and erases to end of line', () => {
    const s = new Screen({ cols: 4, rows: 3 })
    s.write('abcdef')
    expect(s.lines()).toEqual(['abcd', 'ef'])
    s.write('\x1b[1;2H\x1b[K')
    expect(s.lines()).toEqual(['a', 'ef'])
  })
  it('keeps colors, bold and dim, and forgets them where text is erased or scrolled past', () => {
    const plain = { color: null, bg: null, bold: false, dim: false, inverse: false }
    const s = new Screen({ cols: 20, rows: 2 })
    s.write('a\x1b[1;38;2;215;119;87mbc\x1b[0md\x1b[38;5;196me\x1b[39;2mf\x1b[22;7m \x1b[m')
    expect(s.styled(10)).toEqual([
      [
        { ...plain, text: 'a' },
        { ...plain, color: '#d77757', bold: true, text: 'bc' },
        { ...plain, text: 'd' },
        { ...plain, color: '#ff0000', text: 'e' },
        { ...plain, dim: true, text: 'f' },
        { ...plain, inverse: true, text: ' ' },
      ],
    ])
    s.write('\x1b[2Kx\r\n\x1b[31my\x1b[0m\r\nz')
    expect(s.styled(10).map((l) => l.map((r) => [r.text, r.color]))).toEqual([[['      x', null]], [['y', '#e3868f']], [['z', null]]].map((l, i) => (i === 0 ? [[' '.repeat(7) + 'x', null]] : l)))
    expect(s.styled(1).map((l) => l[0]!.text)).toEqual(['z'])
    // a keyboard mode is not a color
    s.write('\x1b[>4;2mw')
    expect(s.styled(1)[0]).toEqual([{ ...plain, text: 'zw' }])
  })
  it('keeps backgrounds to the end of the line, and draws marks as text, not emoji', () => {
    const s = new Screen({ cols: 10, rows: 1 })
    s.write('\x1b[30;48;2;240;240;240mhi  \x1b[49;39m\u23fa')
    expect(s.styled(1)[0]!.map((r) => [r.text, r.color, r.bg])).toEqual([
      ['hi  ', '#5c6669', '#f0f0f0'],
      ['●', null, null],
    ])
    expect([tooDark('#000000'), tooDark('#d77757')]).toEqual([true, false])
  })
})

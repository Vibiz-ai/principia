import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { useEffect, useRef } from 'react'
import { useClient } from '../lib/hooks.tsx'

/**
 * Live terminal of an agent over /v1/stream (term.attach / term.data). Keystrokes and resizes are sent only while
 * this browser is the terminal's one writer (terminal.take); otherwise it is a viewer.
 */
export function TerminalView({ agentId, isWriter }: { agentId: string; isWriter: boolean }) {
  const client = useClient()
  const el = useRef<HTMLDivElement>(null)
  const writer = useRef(isWriter)
  writer.current = isWriter
  const resizeRef = useRef<() => void>(() => {})

  useEffect(() => {
    const host = el.current
    if (!host) return
    const term = new Terminal({
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      cursorBlink: false,
      // a CLI set up for a light terminal writes black text
      minimumContrastRatio: 4.5,
      scrollback: 5000,
      theme: { background: '#050606', foreground: '#CDD4D6', cursor: '#EDF1F2', cursorAccent: '#050606', selectionBackground: 'rgba(255,255,255,0.18)' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    const handle = client.stream.attachTerminal(agentId, {
      onData: (_start, data) => term.write(data),
      // a viewer shows the PTY at its real size (the writer's own size drives the PTY)
      onSize: (cols, rows) => {
        if (!writer.current) term.resize(cols, rows)
      },
      onExit: (code, signal) => term.write(`\r\n\x1b[2m[process ended${code !== null ? `, code ${code}` : ''}${signal !== null ? `, signal ${signal}` : ''}]\x1b[0m\r\n`),
    })
    const input = term.onData((d) => {
      if (writer.current) handle.input(d)
    })
    const resize = () => {
      try {
        fit.fit()
      } catch {
        return
      }
      if (writer.current) handle.resize(Math.max(10, term.cols), Math.max(5, term.rows))
    }
    resizeRef.current = resize
    resize()
    const RO = globalThis.ResizeObserver
    const ro = RO ? new RO(resize) : null
    ro?.observe(host)
    return () => {
      ro?.disconnect()
      input.dispose()
      handle.detach()
      term.dispose()
    }
  }, [client, agentId])

  // becoming the writer: tell the PTY our size
  useEffect(() => {
    if (isWriter) resizeRef.current()
  }, [isWriter])

  return <div className="terminal" ref={el} data-testid="terminal" data-writer={isWriter ? 'yes' : 'no'} />
}

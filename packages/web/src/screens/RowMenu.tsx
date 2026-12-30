/** The menu a right-click opens, at the pointer. Closes on a click elsewhere, Escape, a scroll or leaving the window. */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'

export function RowMenu({ label, x, y, items, onClose }: { label: string; x: number; y: number; items: Array<{ label: string; run: () => void }>; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState({ left: x, top: y })

  // near an edge it opens the other way, so all of it is on screen
  useLayoutEffect(() => {
    const el = box.current!
    const { width, height } = el.getBoundingClientRect()
    setAt({ left: Math.max(8, Math.min(x, innerWidth - width - 8)), top: y + height + 8 > innerHeight ? Math.max(8, y - height) : y })
    const before = document.activeElement as HTMLElement | null
    el.querySelector('button')?.focus()
    return () => {
      // back to where the keyboard was, unless something else took the focus
      if (el.contains(document.activeElement) || document.activeElement === document.body) before?.focus?.()
    }
  }, [x, y])

  useEffect(() => {
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) onClose()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('scroll', outside, true)
    window.addEventListener('blur', onClose)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', outside, true)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const all = [...box.current!.querySelectorAll('button')]
      const i = all.indexOf(document.activeElement as HTMLButtonElement)
      all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus()
    }
  }

  return createPortal(
    <div ref={box} className="menu row-menu" role="menu" aria-label={label} style={at} onKeyDown={key} onContextMenu={(e) => e.preventDefault()}>
      {items.map((i) => (
        <button key={i.label} type="button" role="menuitem" onClick={() => (onClose(), i.run())}>
          {i.label}
        </button>
      ))}
    </div>,
    document.body,
  )
}

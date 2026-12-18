/** A QR code drawn client-side as SVG (dark modules on white, with a quiet zone, so phone cameras read it). */
import qrcode from 'qrcode-generator'
import { useMemo } from 'react'

export function qrPath(text: string): { size: number; d: string } {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const n = qr.getModuleCount()
  let d = ''
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue
      // merge a run of dark modules in the row into one rect
      let len = 1
      while (c + len < n && qr.isDark(r, c + len)) len++
      d += `M${c} ${r}h${len}v1h-${len}z`
      c += len - 1
    }
  }
  return { size: n, d }
}

export function QrCode({ value, label, px = 224 }: { value: string; label: string; px?: number }) {
  const { size, d } = useMemo(() => qrPath(value), [value])
  const q = 4
  return (
    <svg className="qr" role="img" aria-label={label} width={px} height={px} viewBox={`${-q} ${-q} ${size + 2 * q} ${size + 2 * q}`} shapeRendering="crispEdges" data-testid="qr">
      <rect x={-q} y={-q} width={size + 2 * q} height={size + 2 * q} fill="#fff" />
      <path d={d} fill="#0A0C0D" />
    </svg>
  )
}

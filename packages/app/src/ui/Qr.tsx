/** A QR code drawn with SVG (black on white, quiet zone), for another device to scan. */
import { create } from 'qrcode'
import { useMemo } from 'react'
import Svg, { Path, Rect } from 'react-native-svg'

export function Qr({ value, size = 220 }: { value: string; size?: number }) {
  const { n, d } = useMemo(() => {
    const m = create(value, { errorCorrectionLevel: 'M' }).modules
    let path = ''
    for (let y = 0; y < m.size; y++) for (let x = 0; x < m.size; x++) if (m.data[y * m.size + x]) path += `M${x + 4} ${y + 4}h1v1h-1z`
    return { n: m.size + 8, d: path }
  }, [value])
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${n} ${n}`} accessibilityLabel="Pairing QR code">
      <Rect x={0} y={0} width={n} height={n} fill="#FFFFFF" />
      <Path d={d} fill="#000000" />
    </Svg>
  )
}

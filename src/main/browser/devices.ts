/**
 * CLI-FIRST.md §12.5: device emulation presets for `browser device` / browser_device. Pure.
 */
export interface DeviceSpec {
  width: number
  height: number
  scale: number
  mobile: boolean
  /** a user agent for the device; null keeps the browser's own */
  userAgent: string | null
}

const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'

export const DEVICES: Readonly<Record<string, DeviceSpec>> = {
  'iphone-15': { width: 393, height: 852, scale: 3, mobile: true, userAgent: IOS_UA },
  'iphone-15-pro-max': { width: 430, height: 932, scale: 3, mobile: true, userAgent: IOS_UA },
  'iphone-se': { width: 375, height: 667, scale: 2, mobile: true, userAgent: IOS_UA },
  'pixel-8': { width: 412, height: 915, scale: 2.625, mobile: true, userAgent: ANDROID_UA },
  ipad: { width: 820, height: 1180, scale: 2, mobile: true, userAgent: IPAD_UA },
  'ipad-landscape': { width: 1180, height: 820, scale: 2, mobile: true, userAgent: IPAD_UA },
  desktop: { width: 1440, height: 900, scale: 1, mobile: false, userAgent: null }
}
export const DEVICE_NAMES = Object.keys(DEVICES)

/**
 * A device from a preset name and/or explicit sizes (explicit values win over the preset's). null = reset.
 * Throws a plain-words Error on a bad name or size.
 */
export function deviceFrom(o: { name?: string; width?: number; height?: number; scale?: number; mobile?: boolean; reset?: boolean }): DeviceSpec | null {
  if (o.reset) return null
  const key = o.name?.trim().toLowerCase().replace(/\s+/g, '-')
  const preset = key ? DEVICES[key] : undefined
  if (key && !preset) throw new Error(`No device "${o.name}". Presets: ${DEVICE_NAMES.join(', ')}; or give width and height.`)
  const width = o.width ?? preset?.width
  const height = o.height ?? preset?.height
  if (width === undefined || height === undefined) throw new Error(`Give a device name (${DEVICE_NAMES.join(', ')}), or width and height, or reset.`)
  const ok = (n: number, lo: number, hi: number): boolean => Number.isFinite(n) && n >= lo && n <= hi
  if (!ok(width, 200, 4000) || !ok(height, 200, 4000)) throw new Error('Width and height are 200 to 4000 CSS pixels.')
  const scale = o.scale ?? preset?.scale ?? 1
  if (!ok(scale, 0.5, 4)) throw new Error('Scale is 0.5 to 4.')
  const mobile = o.mobile ?? preset?.mobile ?? false
  return { width: Math.round(width), height: Math.round(height), scale, mobile, userAgent: preset?.userAgent ?? null }
}

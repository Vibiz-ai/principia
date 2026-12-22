/** A picked image → the agent's picture: the centre square, 256×256, JPEG, as a data URI (protocol Avatar). */

export const AVATAR_PX = 256
/** the protocol caps an avatar at 200 000 characters */
const MAX_CHARS = 200_000

async function load(file: Blob): Promise<CanvasImageSource & { width: number; height: number }> {
  if (typeof globalThis.createImageBitmap === 'function') return globalThis.createImageBitmap(file)
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function fileToAvatar(file: Blob): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('pick an image file')
  const img = await load(file)
  const side = Math.min(img.width, img.height)
  if (!side) throw new Error('the image is empty')
  const canvas = document.createElement('canvas')
  canvas.width = AVATAR_PX
  canvas.height = AVATAR_PX
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('this browser cannot resize images')
  ctx.fillStyle = '#0A0C0D'
  ctx.fillRect(0, 0, AVATAR_PX, AVATAR_PX)
  ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, AVATAR_PX, AVATAR_PX)
  for (const q of [0.85, 0.7, 0.5]) {
    const uri = canvas.toDataURL('image/jpeg', q)
    if (uri.length <= MAX_CHARS) return uri
  }
  throw new Error('the picture is too large')
}

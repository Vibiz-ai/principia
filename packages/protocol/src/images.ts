/**
 * Pictures in a message. image.upload keeps the picture on the server and answers with its path; the message carries
 * that path in a line of its own, which tells the agent to open the file. Apps show the picture instead of the line.
 */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024
/** base64 characters per part: see VOICE_PART_CHARS */
export const IMAGE_PART_CHARS = 96_000
export const IMAGE_MAX_PARTS = Math.ceil((IMAGE_MAX_BYTES * 4) / 3 / IMAGE_PART_CHARS) + 1
export const IMAGE_ID = /^img_[a-z0-9]{20}\.(?:jpg|png|webp|gif)$/

const LINE = /\n*\[Image attached, open this file to see it: \/[^\]\n]{1,1000}\/(img_[a-z0-9]{20}\.(?:jpg|png|webp|gif))\]/g

/** The message as it is sent: the words, then a line per picture. */
export function withImages(text: string, paths: string[]): string {
  return [text.trim(), ...paths.map((p) => `[Image attached, open this file to see it: ${p}]`)].filter(Boolean).join('\n\n')
}

/** The words and the pictures of a message. */
export function splitImages(message: string): { text: string; images: string[] } {
  const images: string[] = []
  const text = message.replace(LINE, (_, id: string) => {
    images.push(id)
    return ''
  })
  return { text: images.length ? text.trim() : message, images }
}

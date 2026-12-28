/** Sends and fetches the pictures of a message, in parts that fit a relay frame. */
import { IMAGE_MAX_PARTS, IMAGE_PART_CHARS, isRetryable, PrincipiaError, type ArgsIn, type ResultOf } from '@principia/protocol'

export { splitImages, withImages } from '@principia/protocol'

/** Longest side a picture is sent at: what Claude looks at in full. */
export const IMAGE_MAX_SIDE = 1568
export const IMAGES_PER_MESSAGE = 10

/** The size to draw a picture at before sending it (never larger than it is). */
export function fitImage(width: number, height: number): { width: number; height: number } {
  const k = Math.min(1, IMAGE_MAX_SIDE / Math.max(width, height, 1))
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) }
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function retry<T>(work: () => Promise<T>, sleep = wait): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (e) {
      if (attempt >= 4 || !isRetryable(PrincipiaError.from(e).code)) throw e
      await sleep(500 * 2 ** attempt)
    }
  }
}

/** The path of the picture on the VM. */
export async function sendImage(
  call: (args: ArgsIn<'image.upload'>) => Promise<{ path: string | null }>,
  img: { base64: string; mime: ArgsIn<'image.upload'>['mime'] },
  o: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<string> {
  const parts = Math.ceil(img.base64.length / IMAGE_PART_CHARS)
  if (parts === 0) throw new PrincipiaError('invalid_args', 'The picture is empty.')
  if (parts > IMAGE_MAX_PARTS) throw new PrincipiaError('too_large', 'The picture is too large.')
  const uploadId = `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12).padEnd(10, '0')}`
  let path: string | null = null
  for (let part = 0; part < parts; part++) {
    const data = img.base64.slice(part * IMAGE_PART_CHARS, (part + 1) * IMAGE_PART_CHARS)
    path = (await retry(() => call({ uploadId, part, parts, mime: img.mime, data }), o.sleep)).path
  }
  if (!path) throw new PrincipiaError('internal', 'The VM did not get the whole picture.')
  return path
}

/** A sent picture as a data URI. */
export async function fetchImage(call: (args: ArgsIn<'image.get'>) => Promise<ResultOf<'image.get'>>, id: string): Promise<string> {
  let all = ''
  for (let part = 0, parts = 1; part < parts; part++) {
    const r = await retry(() => call({ id, part }))
    parts = r.parts
    all += r.data
    if (parts > IMAGE_MAX_PARTS) throw new PrincipiaError('too_large', 'The picture is too large.')
  }
  return all ? `data:${id.endsWith('.jpg') ? 'image/jpeg' : `image/${id.slice(id.lastIndexOf('.') + 1)}`};base64,${all}` : ''
}

/** Pictures in a message: attach, paste or drop them; sent ones show in the chat. */
import { fetchImage, fitImage, IMAGES_PER_MESSAGE, sendImage, splitImages, withImages } from '@principia/link/images'
import { isLong } from '@principia/link/thread'
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import type { PrincipiaClient } from '../lib/client.ts'
import { errorText, useClient } from '../lib/hooks.tsx'
import { IconButton, ImageIcon, XIcon } from './kit.tsx'

interface Draft {
  id: string
  preview: string
  /** where it is on the VM; null while it is on its way */
  path: string | null
}

export interface ImagesApi {
  drafts: Draft[]
  /** at least one is still on its way */
  sending: boolean
  add(files: Iterable<File>): void
  remove(id: string): void
  clear(): void
  /** the message with its pictures */
  message(text: string): string
}

/** Draws a picture at the size Claude looks at, as a JPEG. */
async function shrink(file: Blob): Promise<string> {
  const bmp = await createImageBitmap(file)
  const { width, height } = fitImage(bmp.width, bmp.height)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('this browser cannot read pictures')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(bmp, 0, 0, width, height)
  bmp.close()
  return canvas.toDataURL('image/jpeg', 0.85)
}

export function useImages(onError: (message: string) => void): ImagesApi {
  const client = useClient()
  const [drafts, setDrafts] = useState<Draft[]>([])
  const count = useRef(0)
  count.current = drafts.length
  const one = async (file: File) => {
    const id = Math.random().toString(36).slice(2)
    try {
      const uri = await shrink(file).catch(() => {
        throw new Error(`${file.name || 'This file'} is not a picture that can be opened here`)
      })
      setDrafts((d) => [...d, { id, preview: uri, path: null }])
      const path = await sendImage(
        async (a) => {
          const r = await client.cmd('image.upload', a)
          if (r.status !== 'ok') throw new Error('the picture was not accepted')
          return r.result
        },
        { base64: uri.slice(uri.indexOf(',') + 1), mime: 'image/jpeg' },
      )
      setDrafts((d) => d.map((x) => (x.id === id ? { ...x, path } : x)))
    } catch (e) {
      setDrafts((d) => d.filter((x) => x.id !== id))
      onError(`Picture not added: ${errorText(e)}`)
    }
  }
  return {
    drafts,
    sending: drafts.some((d) => !d.path),
    add(files) {
      const list = [...files]
      const room = IMAGES_PER_MESSAGE - count.current
      if (list.length > room) onError(`A message takes up to ${IMAGES_PER_MESSAGE} pictures`)
      for (const f of list.slice(0, Math.max(0, room))) void one(f)
    },
    remove: (id) => setDrafts((d) => d.filter((x) => x.id !== id)),
    clear: () => setDrafts([]),
    message: (text) => withImages(text, drafts.flatMap((d) => (d.path ? [d.path] : []))),
  }
}

const pictures = (t: DataTransfer | null) => [...(t?.files ?? [])].filter((f) => f.type.startsWith('image/'))

/** Paste and drop, for the message box's form. */
export function imageHandlers(images: ImagesApi) {
  return {
    onPaste(e: ClipboardEvent) {
      const files = pictures(e.clipboardData)
      if (!files.length) return
      e.preventDefault()
      images.add(files)
    },
    onDragOver(e: DragEvent) {
      if ([...e.dataTransfer.types].includes('Files')) e.preventDefault()
    },
    onDrop(e: DragEvent) {
      if (![...e.dataTransfer.types].includes('Files')) return
      e.preventDefault()
      images.add(pictures(e.dataTransfer))
    },
  }
}

export function AttachButton({ images }: { images: ImagesApi }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <IconButton label="Add pictures" size={40} onClick={() => input.current?.click()}>
        <ImageIcon size={18} />
      </IconButton>
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        className="visually-hidden"
        aria-label="Pictures to send"
        tabIndex={-1}
        onChange={(e) => {
          images.add([...(e.target.files ?? [])])
          e.target.value = ''
        }}
      />
    </>
  )
}

/** The pictures waiting in the message box. */
export function ImageTray({ images }: { images: ImagesApi }) {
  if (!images.drafts.length) return null
  return (
    <ul className="tray" aria-label="Pictures in this message">
      {images.drafts.map((d, i) => (
        <li key={d.id} className={d.path ? undefined : 'tray-sending'}>
          <img src={d.preview} alt={`Picture ${i + 1}${d.path ? '' : ', uploading'}`} />
          <button type="button" aria-label={`Remove picture ${i + 1}`} onClick={() => images.remove(d.id)}>
            <XIcon size={12} width={2.4} />
          </button>
        </li>
      ))}
    </ul>
  )
}

const cache = new WeakMap<PrincipiaClient, Map<string, Promise<string>>>()

function SentImage({ id }: { id: string }) {
  const client = useClient()
  const [src, setSrc] = useState<string | null>(null)
  const [gone, setGone] = useState(false)
  useEffect(() => {
    let on = true
    const mine = cache.get(client) ?? new Map<string, Promise<string>>()
    cache.set(client, mine)
    let p = mine.get(id)
    if (!p) {
      p = fetchImage(async (a) => {
        const r = await client.cmd('image.get', a)
        if (r.status !== 'ok') throw new Error('not available')
        return r.result
      }, id)
      mine.set(id, p)
      p.catch(() => mine.delete(id))
    }
    p.then(
      (s) => on && setSrc(s),
      () => on && setGone(true),
    )
    return () => {
      on = false
    }
  }, [client, id])
  if (gone) return <span className="muted small">Picture not available</span>
  return src ? <img className="sent-image" src={src} alt="Picture you sent" /> : <span className="sent-image sent-image-wait" role="img" aria-label="Loading picture" />
}

/** A message of yours: its words, and its pictures as pictures. */
export function MessageBody({ text }: { text: string }) {
  const m = splitImages(text)
  return (
    <>
      {m.images.length ? (
        <span className="sent-images">
          {m.images.map((id) => (
            <SentImage key={id} id={id} />
          ))}
        </span>
      ) : null}
      {m.text ? <LongText text={m.text} /> : null}
    </>
  )
}

/** A long paste shows its beginning; the rest is one click away. */
function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  if (!isLong(text)) return <span>{text}</span>
  return (
    <>
      <span className={open ? undefined : 'clamp-long'}>{text}</span>
      <button type="button" className="link show-more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? 'Show less' : 'Show more'}
      </button>
    </>
  )
}

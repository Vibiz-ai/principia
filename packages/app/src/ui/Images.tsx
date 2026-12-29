/** Pictures in a message: add them, see them before sending, and see the ones that were sent. */
import { fetchImage, IMAGES_PER_MESSAGE, sendImage, splitImages, withImages } from '@principia/link/images'
import { isLong } from '@principia/link/thread'
import { useEffect, useState } from 'react'
import { ActionSheetIOS, Alert, Image, Platform, Pressable, ScrollView, Text, View } from 'react-native'
import { pickImages, shrinkImage, type ImageSource, type Picked } from '../native/images.ts'
import type { PrincipiaClient } from '../lib/client.ts'
import { useReady } from '../state/session.tsx'
import { ImageIcon, XIcon } from './icons.tsx'
import { IconButton, s } from './kit.tsx'
import { colors } from './theme.ts'

interface Draft {
  id: string
  uri: string
  /** where it is on the VM; null while it is on its way */
  path: string | null
}

export interface ImagesApi {
  drafts: Draft[]
  sending: boolean
  choose(): void
  remove(id: string): void
  clear(): void
  /** the message with its pictures */
  message(text: string): string
}

export function useImages(): ImagesApi {
  const { client } = useReady()
  const [drafts, setDrafts] = useState<Draft[]>([])
  const fail = (e: unknown) => Alert.alert('Picture not added', e instanceof Error ? e.message : String(e))
  const one = async (p: Picked) => {
    const id = Math.random().toString(36).slice(2)
    try {
      const { uri, base64 } = await shrinkImage(p)
      setDrafts((d) => [...d, { id, uri, path: null }])
      const path = await sendImage((a) => client.cmd('image.upload', a), { base64, mime: 'image/jpeg' })
      setDrafts((d) => d.map((x) => (x.id === id ? { ...x, path } : x)))
    } catch (e) {
      setDrafts((d) => d.filter((x) => x.id !== id))
      fail(e)
    }
  }
  const from = (source: ImageSource) => {
    const room = IMAGES_PER_MESSAGE - drafts.length
    if (room <= 0) return Alert.alert('Enough pictures', `A message takes up to ${IMAGES_PER_MESSAGE}.`)
    pickImages(source, room).then((l) => l.slice(0, room).forEach((p) => void one(p)), fail)
  }
  return {
    drafts,
    sending: drafts.some((d) => !d.path),
    choose() {
      if (Platform.OS !== 'ios') return from('library')
      ActionSheetIOS.showActionSheetWithOptions({ options: ['Photo library', 'Take a photo', 'Paste', 'Cancel'], cancelButtonIndex: 3, userInterfaceStyle: 'dark' }, (i) => {
        const source = (['library', 'camera', 'clipboard'] as const)[i]
        // the sheet has to be gone before the picker can open
        if (source) setTimeout(() => from(source), 350)
      })
    },
    remove: (id) => setDrafts((d) => d.filter((x) => x.id !== id)),
    clear: () => setDrafts([]),
    message: (text) => withImages(text, drafts.flatMap((d) => (d.path ? [d.path] : []))),
  }
}

export function AttachButton({ images }: { images: ImagesApi }) {
  return (
    <IconButton label="Add pictures" size={40} onPress={images.choose}>
      <ImageIcon size={18} />
    </IconButton>
  )
}

/** The pictures waiting to be sent. */
export function ImageTray({ images }: { images: ImagesApi }) {
  if (!images.drafts.length) return null
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 10, paddingTop: 8, paddingHorizontal: 4 }}>
      {images.drafts.map((d, i) => (
        <View key={d.id}>
          <Image source={{ uri: d.uri }} accessibilityLabel={`Picture ${i + 1}${d.path ? '' : ', uploading'}`} style={{ width: 64, height: 64, borderRadius: 12, opacity: d.path ? 1 : 0.4 }} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remove picture ${i + 1}`}
            hitSlop={10}
            onPress={() => images.remove(d.id)}
            style={{ position: 'absolute', top: -6, right: -6, width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: '#30373a' }}
          >
            <XIcon size={12} color={colors.ink} width={2.4} />
          </Pressable>
        </View>
      ))}
    </ScrollView>
  )
}

const cache = new WeakMap<PrincipiaClient, Map<string, Promise<string>>>()

function SentImage({ id }: { id: string }) {
  const { client } = useReady()
  const [uri, setUri] = useState<string | null>(null)
  const [ratio, setRatio] = useState(1.4)
  const [gone, setGone] = useState(false)
  useEffect(() => {
    let on = true
    const mine = cache.get(client) ?? new Map<string, Promise<string>>()
    cache.set(client, mine)
    let p = mine.get(id)
    if (!p) {
      p = fetchImage((a) => client.cmd('image.get', a), id)
      mine.set(id, p)
      p.catch(() => mine.delete(id))
    }
    p.then(
      (u) => {
        if (!on) return
        setUri(u)
        Image.getSize(u, (w, h) => on && h > 0 && setRatio(Math.max(0.5, Math.min(3, w / h))), () => undefined)
      },
      () => on && setGone(true),
    )
    return () => {
      on = false
    }
  }, [client, id])
  if (gone) return <Text style={s.muted}>Picture not available</Text>
  const box = { width: 220, aspectRatio: ratio, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.07)' }
  return uri ? <Image source={{ uri }} accessibilityLabel="Picture you sent" style={box} /> : <View accessibilityLabel="Loading picture" style={box} />
}

/** A message of yours: its words, and its pictures as pictures. */
export function MessageBody({ text, color = colors.ink }: { text: string; color?: string }) {
  const m = splitImages(text)
  return (
    <View style={{ gap: 8 }}>
      {m.images.map((id) => (
        <SentImage key={id} id={id} />
      ))}
      {m.text ? <LongText text={m.text} color={color} /> : null}
    </View>
  )
}

/** A long paste shows its beginning; the rest is one tap away. */
function LongText({ text, color }: { text: string; color: string }) {
  const [open, setOpen] = useState(false)
  const long = isLong(text)
  return (
    <>
      <Text style={{ fontSize: 15, lineHeight: 21, color }} selectable numberOfLines={long && !open ? 10 : undefined}>
        {text}
      </Text>
      {long ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((o) => !o)} hitSlop={8}>
          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.soft }}>{open ? 'Show less' : 'Show more'}</Text>
        </Pressable>
      ) : null}
    </>
  )
}

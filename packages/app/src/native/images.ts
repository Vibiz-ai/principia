/** Pictures for a message: from the photo library, the camera or the clipboard, drawn at the size Claude looks at. */
import { fitImage } from '@principia/link/images'
import * as Clipboard from 'expo-clipboard'
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator'
import * as ImagePicker from 'expo-image-picker'

export type ImageSource = 'library' | 'camera' | 'clipboard'
export interface Picked {
  uri: string
  width: number
  height: number
}

export async function pickImages(from: ImageSource, max: number): Promise<Picked[]> {
  if (from === 'clipboard') {
    const c = await Clipboard.getImageAsync({ format: 'jpeg' })
    if (!c) throw new Error('There is no picture on the clipboard.')
    return [{ uri: c.data, width: c.size.width, height: c.size.height }]
  }
  if (from === 'camera' && !(await ImagePicker.requestCameraPermissionsAsync()).granted) throw new Error('Camera access is off. Turn it on in the iPhone’s Settings.')
  const r =
    from === 'camera'
      ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 1 })
      : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: true, selectionLimit: max, quality: 1 })
  return r.canceled ? [] : r.assets.map((a) => ({ uri: a.uri, width: a.width, height: a.height }))
}

export async function shrinkImage(p: Picked): Promise<{ uri: string; base64: string }> {
  const out = await manipulateAsync(p.uri, [{ resize: fitImage(p.width, p.height) }], { compress: 0.85, format: SaveFormat.JPEG, base64: true })
  if (!out.base64) throw new Error('The picture could not be read.')
  return { uri: out.uri, base64: out.base64 }
}

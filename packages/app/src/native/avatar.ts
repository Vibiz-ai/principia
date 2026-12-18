/** Pick a photo, crop it square, and shrink it to a small JPEG data URI (what the server stores as the chat's picture). */
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator'
import * as ImagePicker from 'expo-image-picker'

export async function pickAvatar(): Promise<string | null> {
  const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1], quality: 1 })
  if (res.canceled || !res.assets[0]) return null
  const out = await manipulateAsync(res.assets[0].uri, [{ resize: { width: 256, height: 256 } }], { compress: 0.72, format: SaveFormat.JPEG, base64: true })
  if (!out.base64) throw new Error('could not read the photo')
  return `data:image/jpeg;base64,${out.base64}`
}

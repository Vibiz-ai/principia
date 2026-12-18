/** Small UI preferences (not secrets), kept in the secure store because it is the one store the app already has. */
import * as SecureStore from 'expo-secure-store'

const LAST_PROJECT = 'principia.ui.lastProject'

export async function lastProject(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(LAST_PROJECT)
  } catch {
    return null
  }
}

export async function rememberProject(id: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(LAST_PROJECT, id)
  } catch {}
}

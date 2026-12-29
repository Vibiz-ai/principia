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

/** How a running chat opens: the messages (the default), or the agent's own terminal. */
export type ChatView = 'terminal' | 'chat'
const CHAT_VIEW = 'principia.ui.chatView.2'

export async function chatView(): Promise<ChatView> {
  try {
    return (await SecureStore.getItemAsync(CHAT_VIEW)) === 'terminal' ? 'terminal' : 'chat'
  } catch {
    return 'chat'
  }
}

export async function rememberChatView(v: ChatView): Promise<void> {
  try {
    await SecureStore.setItemAsync(CHAT_VIEW, v)
  } catch {}
}

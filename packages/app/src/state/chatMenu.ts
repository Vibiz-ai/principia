/** The long-press menu of a chat: done, pin, repeat as a routine, rename, change or remove its picture, stop or resume. */
import { TERMINAL_AGENT_STATES, type Agent } from '@principia/protocol'
import { router } from 'expo-router'
import { useCallback } from 'react'
import { ActionSheetIOS, Alert, Platform } from 'react-native'
import { canClear } from '../lib/cleared.ts'
import { pickAvatar } from '../native/avatar.ts'
import { useReady } from './session.tsx'

/** `onDone` lets a list mark the row itself (it leaves at once, with an Undo). */
export function useChatMenu(onChanged?: (a: Agent) => void, onDone?: (a: Agent) => void) {
  const { client } = useReady()
  return useCallback(
    (a: Agent, o: { withOpen?: boolean } = {}) => {
      const fail = (what: string) => (e: unknown) => Alert.alert(what, e instanceof Error ? e.message : String(e))
      const update = async (p: { name?: string; avatar?: string | null }) => {
        const out = await client.cmd('agent.update', { agentId: a.id, ...p })
        onChanged?.(out)
      }
      const rename = () => {
        if (Platform.OS !== 'ios') return Alert.alert('Rename', 'Renaming is on iPhone for now.')
        Alert.prompt('Rename chat', undefined, (name) => {
          const n = name?.trim()
          if (n && n !== a.name) update({ name: n.slice(0, 80) }).catch(fail('Not renamed'))
        }, 'plain-text', a.name)
      }
      const picture = () =>
        pickAvatar()
          .then((avatar) => (avatar ? update({ avatar }) : undefined))
          .catch(fail('Picture not changed'))
      const ended = TERMINAL_AGENT_STATES.includes(a.state)
      const stopResume = () =>
        (ended ? client.cmd('agent.resume', { agentId: a.id }) : client.cmd('agent.stop', { agentId: a.id })).then((x) => onChanged?.(x)).catch(fail(ended ? 'Not resumed' : 'Not stopped'))

      const pin = () =>
        client
          .cmd('agent.pin', { agentId: a.id, pinned: !a.pinnedAt })
          .then((x) => onChanged?.(x))
          .catch(fail(a.pinnedAt ? 'Not unpinned' : 'Not pinned'))

      const clear = (cleared: boolean) => {
        if (cleared && onDone) return onDone(a)
        client
          .cmd('agent.clear', { agentId: a.id, cleared })
          .then((x) => onChanged?.(x))
          .catch(fail(cleared ? 'Not marked done' : 'Not brought back'))
      }

      const items: Array<{ label: string; run: () => void; destructive?: boolean }> = [
        ...(o.withOpen ? [{ label: 'Open', run: () => router.push(`/agent/${a.id}`) }] : []),
        ...(a.clearedAt ? [{ label: 'Back to the list', run: () => clear(false) }] : canClear(a) ? [{ label: 'Done', run: () => clear(true) }] : []),
        { label: a.pinnedAt ? 'Unpin' : 'Pin', run: () => void pin() },
        { label: 'Repeat…', run: () => router.push(`/repeat/${a.id}`) },
        { label: 'Rename', run: rename },
        { label: a.avatar ? 'Change picture' : 'Add picture', run: () => void picture() },
        ...(a.avatar ? [{ label: 'Remove picture', run: () => void update({ avatar: null }).catch(fail('Picture not removed')) }] : []),
        { label: ended ? 'Resume' : 'Stop', run: () => void stopResume(), destructive: !ended },
      ]
      const note = a.origin.kind === 'routine' ? 'The picture carries over to this routine’s next runs.' : undefined
      if (Platform.OS === 'ios') {
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title: a.name,
            ...(note ? { message: note } : {}),
            options: [...items.map((i) => i.label), 'Cancel'],
            cancelButtonIndex: items.length,
            destructiveButtonIndex: items.findIndex((i) => i.destructive),
          },
          (i) => items[i]?.run(),
        )
      } else Alert.alert(a.name, note, [...items.map((i) => ({ text: i.label, onPress: i.run })), { text: 'Cancel', style: 'cancel' as const }])
    },
    [client, onChanged, onDone],
  )
}

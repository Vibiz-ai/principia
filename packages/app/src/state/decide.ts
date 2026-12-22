/** Approve / deny, with Face ID and a presence proof when the approval is risky. One idempotency key per tap. */
import type { Approval } from '@principia/protocol'
import { useCallback, useState } from 'react'
import { Alert } from 'react-native'
import { needsPresence, type Decision } from '../lib/presence.ts'
import { useReady } from './session.tsx'

export function useDecide(onDone: () => void) {
  const { client, presence } = useReady()
  const [busy, setBusy] = useState<string | null>(null)
  const decide = useCallback(
    /** note: goes to the agent with the decision ("Deny and send") */
    async (a: Approval, decision: Decision, note?: string): Promise<boolean> => {
      setBusy(a.id)
      try {
        const proof = needsPresence(a) ? await presence(a.id, decision) : undefined
        const n = note?.trim()
        await client.cmd('approval.decide', { approvalId: a.id, decision, ...(n ? { note: n } : {}), ...(proof ? { presence: proof } : {}) })
        onDone()
        return true
      } catch (e) {
        Alert.alert(decision === 'approve' ? 'Not approved' : 'Not denied', e instanceof Error ? e.message : String(e))
        return false
      } finally {
        setBusy(null)
      }
    },
    [client, presence, onDone],
  )
  return { decide, busy }
}

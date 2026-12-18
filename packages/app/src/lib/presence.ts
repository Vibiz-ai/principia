/** Presence proofs: the Face ID gated signing key signs one decision on one approval. */
import { presenceSigningString, type Approval, type PresenceProof } from '@principia/protocol'
import { signText } from './crypto.ts'

export type Decision = 'approve' | 'deny'

export function makePresenceProof(p: { deviceId: string; approvalId: string; decision: Decision; signSecret: Uint8Array; at?: string }): PresenceProof {
  const at = p.at ?? new Date().toISOString()
  return { deviceId: p.deviceId, at, signature: signText(presenceSigningString(p.approvalId, p.decision, at), p.signSecret) }
}

/** Risky approvals need the proof for either decision (the server checks the signed decision). */
export function needsPresence(a: Pick<Approval, 'risky' | 'kind'>): boolean {
  return a.risky || a.kind === 'risky_action'
}

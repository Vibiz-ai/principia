import { outbox, type Outgoing } from '@principia/link/outbox'
import { useSyncExternalStore } from 'react'

export * from '@principia/link/outbox'

export const useOutbox = (agentId: string): Outgoing[] => useSyncExternalStore(outbox.watch, () => outbox.get(agentId))

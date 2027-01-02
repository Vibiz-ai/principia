import { cleanup, render } from '@testing-library/react'
import { outbox } from '@principia/link/outbox'
import type { ReactElement } from 'react'
import { afterEach, beforeEach } from 'vitest'
import type { PrincipiaClient } from '../src/lib/client.ts'
import { ClientProvider } from '../src/lib/hooks.tsx'

// jsdom has none
globalThis.scrollTo = () => {}

// most tests read the messages; the ones about the terminal default clear this
beforeEach(() => globalThis.localStorage?.setItem('principia.chatView.2', 'chat'))
afterEach(() => {
  cleanup()
  outbox.clear()
  globalThis.location.hash = ''
  globalThis.localStorage?.clear()
})

export function renderWith(client: PrincipiaClient, ui: ReactElement) {
  return render(<ClientProvider client={client}>{ui}</ClientProvider>)
}

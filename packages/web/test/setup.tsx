import { cleanup, render } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach } from 'vitest'
import type { PrincipiaClient } from '../src/lib/client.ts'
import { ClientProvider } from '../src/lib/hooks.tsx'

afterEach(() => {
  cleanup()
  globalThis.location.hash = ''
  globalThis.localStorage?.clear()
})

export function renderWith(client: PrincipiaClient, ui: ReactElement) {
  return render(<ClientProvider client={client}>{ui}</ClientProvider>)
}

import { describe, expect, it } from 'vitest'
import { pushRegistrar, type PushTry } from '../src/lib/pushRegistrar.ts'

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('push registration', () => {
  it('registers at start and again on reconnect only while the last try failed', async () => {
    const answers: PushTry[] = ['error', 'error', 'registered']
    let calls = 0
    const seen: PushTry[] = []
    const r = pushRegistrar(async () => answers[calls++]!, (s) => seen.push(s))
    r.start()
    await tick()
    expect(seen).toEqual(['error'])
    r.onConnected(false)
    await tick()
    expect(calls).toBe(1)
    r.onConnected(true)
    await tick()
    r.onConnected(true)
    await tick()
    expect(seen).toEqual(['error', 'error', 'registered'])
    r.onConnected(true)
    await tick()
    expect(calls).toBe(3)
  })

  it('one try at a time; a throw counts as an error; denied is left alone', async () => {
    let calls = 0
    let release: (s: PushTry) => void = () => {}
    const seen: PushTry[] = []
    const r = pushRegistrar(
      () => (calls++, calls === 1 ? Promise.reject(new Error('x')) : new Promise<PushTry>((res) => (release = res))),
      (s) => seen.push(s),
    )
    r.start()
    await tick()
    expect(seen).toEqual(['error'])
    r.onConnected(true)
    r.onConnected(true)
    expect(calls).toBe(2)
    release('denied')
    await tick()
    r.onConnected(true)
    await tick()
    expect(calls).toBe(2)
    expect(seen).toEqual(['error', 'denied'])
  })
})

import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { csp, resolveInside, serve } from '../src/serve.ts'
import { SecureStore, type Cipher } from '../src/store.ts'

const fake = (available = true): Cipher => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from(`enc:${Buffer.from(s).toString('base64')}`),
  decryptString: (b) => Buffer.from(b.toString().replace(/^enc:/, ''), 'base64').toString(),
})

describe('SecureStore', () => {
  it('keeps values encrypted on disk and reads them back', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'p2d-')), 'pairing.json')
    const a = new SecureStore(file, fake())
    a.setItem('principia.relay', '{"boxSecret":"SECRET"}')
    expect(readFileSync(file, 'utf8')).not.toContain('SECRET')
    const b = new SecureStore(file, fake())
    expect(b.getItem('principia.relay')).toBe('{"boxSecret":"SECRET"}')
    b.removeItem('principia.relay')
    expect(new SecureStore(file, fake()).getItem('principia.relay')).toBeNull()
  })
  it('never writes plain text when the Keychain is unavailable', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'p2d-')), 'pairing.json')
    const s = new SecureStore(file, fake(false))
    s.setItem('k', 'SECRET')
    expect(s.getItem('k')).toBe('SECRET')
    expect(() => readFileSync(file)).toThrow()
  })
  it('starts empty on a damaged file', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'p2d-')), 'pairing.json')
    writeFileSync(file, 'not json')
    expect(new SecureStore(file, fake()).getItem('k')).toBeNull()
  })
})

describe('serve', () => {
  const root = mkdtempSync(join(tmpdir(), 'p2w-'))
  mkdirSync(join(root, 'assets'))
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>P</title>')
  writeFileSync(join(root, 'assets', 'a-123.js'), 'console.log(1)')
  const relay = 'https://relay.example.run.app'

  it('serves files with types and the CSP allowing only the relay', async () => {
    const r = await serve(root, 'app://principia/assets/a-123.js', relay)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toContain('javascript')
    expect(r.headers.get('content-security-policy')).toContain("connect-src 'self' https://relay.example.run.app wss://relay.example.run.app")
    expect(csp(relay)).toContain("script-src 'self'")
  })
  it('falls back to index.html for app routes, 404s missing assets', async () => {
    expect(await (await serve(root, 'app://principia/', relay)).text()).toContain('<title>P')
    expect(await (await serve(root, 'app://principia/agents/x', relay)).text()).toContain('<title>P')
    expect((await serve(root, 'app://principia/assets/nope.js', relay)).status).toBe(404)
  })
  it('never leaves its folder', async () => {
    expect(resolveInside(root, '/../../etc/passwd')).toBeNull()
    expect(resolveInside(root, '/%2e%2e/%2e%2e/etc/passwd')).toBeNull()
    expect((await serve(root, 'app://principia/%2e%2e%2f%2e%2e%2fetc%2fpasswd', relay)).status).toBe(404)
  })
})

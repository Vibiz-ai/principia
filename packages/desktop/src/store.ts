/**
 * The renderer's key-value store, kept on disk with every value encrypted by the OS (safeStorage: the macOS
 * Keychain holds the key). It holds the pairing (the tunnel's X25519 secret), so it must never be plain text:
 * if encryption is not available the store refuses to persist and keeps values in memory only.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface Cipher {
  isEncryptionAvailable(): boolean
  encryptString(s: string): Buffer
  decryptString(b: Buffer): string
}

export class SecureStore {
  private mem = new Map<string, string>()
  private file: string
  private cipher: Cipher
  constructor(file: string, cipher: Cipher) {
    this.file = file
    this.cipher = cipher
    if (!existsSync(file) || !cipher.isEncryptionAvailable()) return
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
      for (const [k, v] of Object.entries(raw)) this.mem.set(k, cipher.decryptString(Buffer.from(v, 'base64')))
    } catch {
      // unreadable (another Mac's Keychain, a damaged file): start unpaired rather than crash
      this.mem.clear()
    }
  }
  getItem(k: string): string | null {
    return this.mem.get(k) ?? null
  }
  setItem(k: string, v: string): void {
    this.mem.set(k, String(v))
    this.flush()
  }
  removeItem(k: string): void {
    this.mem.delete(k)
    this.flush()
  }
  private flush(): void {
    if (!this.cipher.isEncryptionAvailable()) return
    const out: Record<string, string> = {}
    for (const [k, v] of this.mem) out[k] = this.cipher.encryptString(v).toString('base64')
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(`${this.file}.tmp`, JSON.stringify(out), { mode: 0o600 })
    renameSync(`${this.file}.tmp`, this.file)
  }
}

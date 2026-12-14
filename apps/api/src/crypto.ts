import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'

const ALGO = 'aes-256-gcm'
const IV_LEN = 12
const TAG_LEN = 16
export const ENCRYPTION_KEY_RE = /^[0-9a-f]{64}$/i

export function validateEncryptionKey(raw: string | undefined): void {
  if (raw !== undefined && !ENCRYPTION_KEY_RE.test(raw)) {
    throw new Error('ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)')
  }
}

function getKey(): Buffer {
  const raw = process.env.ENCRYPTION_KEY
  if (!raw) throw new Error('ENCRYPTION_KEY env var required for encrypting sensitive data')
  if (!ENCRYPTION_KEY_RE.test(raw)) throw new Error('ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)')
  return Buffer.from(raw, 'hex')
}

export function encrypt(plaintext: string): string {
  const key = getKey()
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv(ALGO, key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('hex')}:${encrypted.toString('hex')}:${tag.toString('hex')}`
}

export function decrypt(ciphertext: string): string {
  const key = getKey()
  const [ivHex, encHex, tagHex] = ciphertext.split(':')
  if (!ivHex || !encHex || !tagHex) throw new Error('Invalid encrypted format')
  const iv = Buffer.from(ivHex, 'hex')
  const enc = Buffer.from(encHex, 'hex')
  const tag = Buffer.from(tagHex, 'hex')
  const decipher = createDecipheriv(ALGO, key, iv, { authTagLength: TAG_LEN })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
}

export function isEncrypted(value: string): boolean {
  return /^[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/.test(value)
}

export function encryptIfNeeded(plaintext: string | null | undefined): string | null {
  if (!plaintext) return null
  if (!process.env.ENCRYPTION_KEY) return plaintext
  return encrypt(plaintext)
}

/**
 * The stored secret in clear, or null when it is encrypted and cannot be decrypted (key missing or wrong). The
 * ciphertext is never handed out as if it were the secret. Values stored before encryption was enabled pass through.
 */
export function decryptIfNeeded(value: string | null | undefined): string | null {
  if (!value) return null
  if (!isEncrypted(value)) return value
  try { return decrypt(value) } catch {
    console.error('a stored secret could not be decrypted: check ENCRYPTION_KEY')
    return null
  }
}

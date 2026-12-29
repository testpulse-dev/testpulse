import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'

const ALGO = 'aes-256-gcm'
const IV_LEN = 12
const TAG_LEN = 16
const CIPHERTEXT_VERSION = 'v1'
export const ENCRYPTION_KEY_RE = /^[0-9a-f]{64}$/i
const V1_ENCRYPTED_RE = /^v1:[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/
const LEGACY_ENCRYPTED_RE = /^[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/

export function validateEncryptionKey(raw: string | undefined, name = 'ENCRYPTION_KEY'): void {
  if (raw !== undefined && !ENCRYPTION_KEY_RE.test(raw)) {
    throw new Error(`${name} must be exactly 64 hex characters (32 bytes)`)
  }
}

export type EncryptionConfigResult =
  | { ok: true; warning?: string }
  | { ok: false; error: string }

/**
 * Validates ENCRYPTION_KEY / ENCRYPTION_KEY_PREVIOUS startup configuration.
 * Missing ENCRYPTION_KEY fails in production, or in any non-test environment where ADMIN_PASSWORD is set
 * unless TESTPULSE_ALLOW_PLAINTEXT_SECRETS=true explicitly opts out.
 */
export function validateEncryptionConfig(env: NodeJS.ProcessEnv = process.env): EncryptionConfigResult {
  const key = env.ENCRYPTION_KEY
  const prevKey = env.ENCRYPTION_KEY_PREVIOUS
  if (prevKey !== undefined && prevKey !== '') {
    try {
      validateEncryptionKey(prevKey, 'ENCRYPTION_KEY_PREVIOUS')
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
  if (!key) {
    const msg = 'ENCRYPTION_KEY is not set: repo tokens, Slack webhooks and the MFA secret would be stored in plaintext (generate one with `openssl rand -hex 32`)'
    const mustFail =
      env.NODE_ENV === 'production' ||
      (Boolean(env.ADMIN_PASSWORD) && env.TESTPULSE_ALLOW_PLAINTEXT_SECRETS !== 'true' && env.NODE_ENV !== 'test')
    if (mustFail) return { ok: false, error: msg }
    return { ok: true, warning: msg }
  }
  try {
    validateEncryptionKey(key, 'ENCRYPTION_KEY')
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  return { ok: true }
}

function getKey(): Buffer {
  const raw = process.env.ENCRYPTION_KEY
  if (!raw) throw new Error('ENCRYPTION_KEY env var required for encrypting sensitive data')
  if (!ENCRYPTION_KEY_RE.test(raw)) throw new Error('ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)')
  return Buffer.from(raw, 'hex')
}

function parseCiphertext(ciphertext: string): { ivHex: string; encHex: string; tagHex: string } {
  const parts = ciphertext.split(':')
  if (parts.length === 4 && parts[0] === CIPHERTEXT_VERSION) {
    const [, ivHex, encHex, tagHex] = parts
    if (!ivHex || !encHex || !tagHex) throw new Error('Invalid encrypted format')
    return { ivHex, encHex, tagHex }
  }
  if (parts.length === 3) {
    const [ivHex, encHex, tagHex] = parts
    if (!ivHex || !encHex || !tagHex) throw new Error('Invalid encrypted format')
    return { ivHex, encHex, tagHex }
  }
  throw new Error('Invalid encrypted format')
}

function decryptWithKey(ciphertext: string, keyHex: string): string {
  if (!ENCRYPTION_KEY_RE.test(keyHex)) throw new Error('ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)')
  const { ivHex, encHex, tagHex } = parseCiphertext(ciphertext)
  const key = Buffer.from(keyHex, 'hex')
  const iv = Buffer.from(ivHex, 'hex')
  const enc = Buffer.from(encHex, 'hex')
  const tag = Buffer.from(tagHex, 'hex')
  const decipher = createDecipheriv(ALGO, key, iv, { authTagLength: TAG_LEN })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
}

export function encrypt(plaintext: string): string {
  const key = getKey()
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv(ALGO, key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${CIPHERTEXT_VERSION}:${iv.toString('hex')}:${encrypted.toString('hex')}:${tag.toString('hex')}`
}

export function decrypt(ciphertext: string): string {
  return decryptWithKey(ciphertext, getKey().toString('hex'))
}

export function isEncrypted(value: string): boolean {
  return V1_ENCRYPTED_RE.test(value) || LEGACY_ENCRYPTED_RE.test(value)
}

export function encryptIfNeeded(plaintext: string | null | undefined): string | null {
  if (!plaintext) return null
  if (!process.env.ENCRYPTION_KEY) return plaintext
  return encrypt(plaintext)
}

export type StoredSecretResult =
  | { status: 'absent'; value: null }
  | { status: 'ok'; value: string }
  | { status: 'error'; value: null }

/**
 * Resolves a stored secret into absent, ok (plaintext), or error (encrypted but undecryptable).
 * Tries ENCRYPTION_KEY first, then falls back to ENCRYPTION_KEY_PREVIOUS (decrypt-only rotation key).
 */
export function decryptStoredSecret(value: string | null | undefined): StoredSecretResult {
  if (!value) return { status: 'absent', value: null }
  if (!isEncrypted(value)) return { status: 'ok', value }

  const candidates = [process.env.ENCRYPTION_KEY, process.env.ENCRYPTION_KEY_PREVIOUS]
    .filter((k): k is string => Boolean(k))
    .filter((k, i, arr) => arr.indexOf(k) === i)

  for (const keyHex of candidates) {
    try {
      return { status: 'ok', value: decryptWithKey(value, keyHex) }
    } catch {
      // Try next rotation key before failing closed.
    }
  }
  console.error('a stored secret could not be decrypted: check ENCRYPTION_KEY / ENCRYPTION_KEY_PREVIOUS')
  return { status: 'error', value: null }
}

/**
 * The stored secret in clear, or null when it is encrypted and cannot be decrypted (key missing or wrong). The
 * ciphertext is never handed out as if it were the secret. Values stored before encryption was enabled pass through.
 */
export function decryptIfNeeded(value: string | null | undefined): string | null {
  const result = decryptStoredSecret(value)
  return result.status === 'ok' ? result.value : null
}

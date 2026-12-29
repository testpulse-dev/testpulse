import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { decryptIfNeeded, encryptIfNeeded } from '../src/crypto.js'
import { slackText } from '../src/webhook.js'

test('an undecryptable secret yields null, never the ciphertext; legacy plaintext passes through', () => {
  const saved = process.env.ENCRYPTION_KEY
  const savedPrev = process.env.ENCRYPTION_KEY_PREVIOUS
  try {
    delete process.env.ENCRYPTION_KEY_PREVIOUS
    process.env.ENCRYPTION_KEY = '1'.repeat(64)
    const stored = encryptIfNeeded('s3cret')!
    assert.match(stored, /^v1:[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/)
    assert.equal(decryptIfNeeded(stored), 's3cret')
    assert.equal(decryptIfNeeded('https://hooks.slack.com/legacy'), 'https://hooks.slack.com/legacy')

    // Legacy unversioned <iv>:<ct>:<tag> stays decryptable.
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', Buffer.from('1'.repeat(64), 'hex'), iv)
    const legacy = `${iv.toString('hex')}:${Buffer.concat([cipher.update('old', 'utf8'), cipher.final()]).toString('hex')}:${cipher.getAuthTag().toString('hex')}`
    assert.equal(decryptIfNeeded(legacy), 'old')

    // Rotation fallback via ENCRYPTION_KEY_PREVIOUS works for both v1 and legacy.
    process.env.ENCRYPTION_KEY = '2'.repeat(64)
    assert.equal(decryptIfNeeded(stored), null)
    process.env.ENCRYPTION_KEY_PREVIOUS = '1'.repeat(64)
    assert.equal(decryptIfNeeded(stored), 's3cret')
    assert.equal(decryptIfNeeded(legacy), 'old')

    delete process.env.ENCRYPTION_KEY_PREVIOUS
    delete process.env.ENCRYPTION_KEY
    assert.equal(decryptIfNeeded(stored), null)
  } finally {
    if (saved === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = saved
    if (savedPrev === undefined) delete process.env.ENCRYPTION_KEY_PREVIOUS
    else process.env.ENCRYPTION_KEY_PREVIOUS = savedPrev
  }
})

test('Slack control sequences in names are escaped', () => {
  assert.equal(slackText('<!channel> a & b'), '&lt;!channel&gt; a &amp; b')
})

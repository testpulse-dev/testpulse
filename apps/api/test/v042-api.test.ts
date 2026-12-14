import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { validateEncryptionKey } from '../src/crypto.js'
import { isAllowedWebhookUrl } from '../src/webhook.js'
import { FailureLimiter, loginLimiter, mfaLimiter } from '../src/limiter.js'
import { SessionStore } from '../src/session.js'
import { registerAuthGate } from '../src/gate.js'

process.env.DATABASE_URL = 'postgres://unused:unused@127.0.0.1:1/unused'
process.env.ADMIN_PASSWORD = 'v042-test-password'

test('validateEncryptionKey enforces exact 64 hex chars', () => {
  assert.doesNotThrow(() => validateEncryptionKey(undefined))
  assert.doesNotThrow(() => validateEncryptionKey('a'.repeat(64)))
  assert.doesNotThrow(() => validateEncryptionKey('0123456789abcdef'.repeat(4).toUpperCase()))
  assert.throws(() => validateEncryptionKey('a'.repeat(63)), /64 hex/)
  assert.throws(() => validateEncryptionKey('a'.repeat(64) + 'extra'), /64 hex/)
  assert.throws(() => validateEncryptionKey('z'.repeat(64)), /64 hex/)
})

test('isAllowedWebhookUrl restricts ports to default or 443', () => {
  assert.equal(isAllowedWebhookUrl('https://hooks.slack.com/services/T/B/X'), true)
  assert.equal(isAllowedWebhookUrl('https://hooks.slack.com:443/services/T/B/X'), true)
  assert.equal(isAllowedWebhookUrl('https://hooks.slack.com:8443/services/T/B/X'), false)
  assert.equal(isAllowedWebhookUrl('https://hooks.slack.com:80/services/T/B/X'), false)
})

test('FailureLimiter.retryAfter is read-only and mfaLimiter is isolated from loginLimiter', () => {
  const l = new FailureLimiter(5, 20, 900_000, 900_000, () => 0)
  for (let i = 0; i < 500; i++) {
    assert.equal(l.retryAfter(`unseen-${i}`), 0)
  }
  assert.equal((l as unknown as { buckets: Map<string, unknown> }).buckets.size, 0, 'retryAfter must not allocate buckets')

  loginLimiter.reset()
  mfaLimiter.reset()
  try {
    for (let i = 0; i < 25; i++) mfaLimiter.recordFailure(`10.0.0.${i}`)
    assert.ok(mfaLimiter.retryAfter('10.0.0.99') > 0)
    assert.equal(loginLimiter.retryAfter('10.0.0.99'), 0, 'mfaLimiter must not lock public loginLimiter')
  } finally {
    loginLimiter.reset()
    mfaLimiter.reset()
  }
})

test('SessionStore supports touch: false and revokeOthers', () => {
  let now = 0
  const store = new SessionStore(() => now)
  const a = store.create().token
  const b = store.create().token

  now += 119 * 60_000
  assert.equal(store.validate(a, { touch: false }), true)
  now += 2 * 60_000 // total 121 min since last real activity -> idle timeout expired
  assert.equal(store.validate(a, { touch: false }), false)

  const c = store.create().token
  store.revokeOthers(c)
  assert.equal(store.validate(b), false)
  assert.equal(store.validate(c), true)
})

test('gate blocks project tokens from codebase-scan', async () => {
  const app = Fastify()
  registerAuthGate(app, {
    insecureNoAuth: false,
    tokenSlug: async raw => (raw === 'tp_alpha_tok' ? 'alpha' : null),
    runSlug: async () => null
  })
  app.post('/api/projects/:slug/codebase-scan', async () => ({ ok: true }))
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects/alpha/codebase-scan',
    headers: { authorization: 'Bearer tp_alpha_tok' },
    payload: { codebaseSummary: 'code' }
  })
  assert.equal(res.statusCode, 403)
  await app.close()
})

test('app sets strict API CSP and no-store on session probe', async () => {
  const { buildApp } = await import('../src/app.js')
  const app = await buildApp({ logger: false })
  try {
    const res = await app.inject({ method: 'GET', url: '/api/admin/session' })
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    const csp = String(res.headers['content-security-policy'] ?? '')
    assert.ok(csp.includes("default-src 'none'"), csp)
    assert.ok(csp.includes("frame-ancestors 'none'"), csp)
  } finally {
    await app.close()
  }
})

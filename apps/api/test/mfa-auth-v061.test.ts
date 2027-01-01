import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import Fastify from 'fastify'
import * as OTPAuth from 'otpauth'
import { registerAuthGate, resolveDemoProjectSlug, type GateDeps } from '../src/gate.js'
import { mfaLimiter, safeEqual } from '../src/limiter.js'
import { sessions } from '../src/session.js'
import {
  decryptIfNeeded,
  decryptStoredSecret,
  encryptIfNeeded,
  isEncrypted,
  validateEncryptionConfig
} from '../src/crypto.js'
import {
  isMfaEnabled,
  mfaRoutes,
  verifyMfaCode,
  verifyMfaCodeDetailed,
  type AdminSettingsRow,
  type ClaimTotpStepOptions,
  type MfaStore
} from '../src/routes/mfa.js'
import { sessionRoutes } from '../src/routes/session.js'
import { resolveDigestWebhook } from '../src/services/digest.js'

process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://unused:unused@127.0.0.1:1/unused'

function makeFakeMfaStore(initial: AdminSettingsRow | null = null) {
  let row: AdminSettingsRow | null = initial ? { ...initial } : null
  const claimCalls: Array<{ step: number; opts: ClaimTotpStepOptions }> = []
  let disableCalls = 0
  let saveCalls = 0

  const store: MfaStore = {
    async getSettings() {
      return row ? { ...row } : null
    },
    async ensureSettings() {
      if (!row) row = { mfaEnabled: false, mfaSecret: null, lastTotpStep: null }
      return { ...row }
    },
    async savePendingSecret(encryptedSecret, _now) {
      saveCalls++
      if (row?.mfaEnabled) return false
      row = { mfaEnabled: false, mfaSecret: encryptedSecret, lastTotpStep: null }
      return true
    },
    async claimTotpStep(step, opts) {
      claimCalls.push({ step, opts })
      if (!row) return false
      if (opts.requireEnabled && !row.mfaEnabled) return false
      if (opts.requireSecret !== undefined && row.mfaSecret !== opts.requireSecret) return false
      if (row.lastTotpStep !== null && row.lastTotpStep >= step) return false
      row = {
        ...row,
        lastTotpStep: step,
        mfaEnabled: opts.enable ? true : row.mfaEnabled
      }
      return true
    },
    async disableMfa(_now) {
      disableCalls++
      if (row) row = { ...row, mfaEnabled: false, mfaSecret: null }
    }
  }

  return {
    store,
    getRow: () => (row ? { ...row } : null),
    setRow: (next: AdminSettingsRow | null) => {
      row = next ? { ...next } : null
    },
    claimCalls,
    getDisableCalls: () => disableCalls,
    getSaveCalls: () => saveCalls
  }
}

function makeTotp(secret: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({
    issuer: 'Testpulse',
    label: 'admin',
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secret)
  })
}

function legacyEncrypt(plaintext: string, keyHex: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('hex')}:${encrypted.toString('hex')}:${tag.toString('hex')}`
}

async function buildMfaApp(store: MfaStore, now: () => number = Date.now) {
  const app = Fastify()
  const deps: GateDeps = {
    insecureNoAuth: false,
    tokenSlug: async () => null,
    runSlug: async () => null,
    demoReadOnly: false
  }
  registerAuthGate(app, deps)
  await app.register(sessionRoutes)
  await app.register(mfaRoutes, { store, now })
  return app
}

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  try {
    const out = fn()
    if (out instanceof Promise) {
      return out.finally(restore) as T
    }
    restore()
    return out
  } catch (err) {
    restore()
    throw err
  }
}

test('resolveDemoProjectSlug defaults fail-closed to demo-acme-bank unless DEMO_ALLOW_ALL_PROJECTS=true', () => {
  assert.equal(resolveDemoProjectSlug(undefined, {}), 'demo-acme-bank')
  assert.equal(resolveDemoProjectSlug('', {}), 'demo-acme-bank')
  assert.equal(resolveDemoProjectSlug('   ', { DEMO_PROJECT_SLUG: '  ' }), 'demo-acme-bank')
  assert.equal(resolveDemoProjectSlug(undefined, { DEMO_PROJECT_SLUG: 'custom-demo' }), 'custom-demo')
  assert.equal(resolveDemoProjectSlug('override-slug', { DEMO_PROJECT_SLUG: 'env-slug' }), 'override-slug')
  assert.equal(resolveDemoProjectSlug(undefined, { DEMO_ALLOW_ALL_PROJECTS: 'true' }), undefined)
  assert.equal(resolveDemoProjectSlug('', { DEMO_ALLOW_ALL_PROJECTS: 'true' }), undefined)
  assert.equal(resolveDemoProjectSlug(undefined, { DEMO_ALLOW_ALL_PROJECTS: 'true', DEMO_PROJECT_SLUG: 'scoped' }), 'scoped')
  assert.equal(resolveDemoProjectSlug(undefined, { DEMO_ALLOW_ALL_PROJECTS: 'false' }), 'demo-acme-bank')
})

test('DEMO_READ_ONLY with unset DEMO_PROJECT_SLUG blocks other projects and allows demo-acme-bank', async () => {
  await withEnv(
    { DEMO_READ_ONLY: 'true', DEMO_PROJECT_SLUG: undefined, DEMO_ALLOW_ALL_PROJECTS: undefined },
    async () => {
      const app = Fastify()
      registerAuthGate(app, {
        insecureNoAuth: false,
        tokenSlug: async () => null,
        runSlug: async id => (id === 'run-demo' ? 'demo-acme-bank' : 'other-secret-proj')
      })
      app.get('/api/projects/:slug/health', async req => ({ auth: req.auth }))
      app.get('/api/runs/:id', async req => ({ auth: req.auth }))
      await app.register(sessionRoutes)
      try {
        const session = await app.inject({ method: 'GET', url: '/api/admin/session' })
        assert.equal(session.statusCode, 200)
        assert.equal(session.json().demoProjectSlug, 'demo-acme-bank')

        const ok = await app.inject({ method: 'GET', url: '/api/projects/demo-acme-bank/health' })
        assert.equal(ok.statusCode, 200)
        assert.deepEqual(ok.json().auth, { kind: 'demo', slug: 'demo-acme-bank' })

        const blocked = await app.inject({ method: 'GET', url: '/api/projects/other-secret-proj/health' })
        assert.equal(blocked.statusCode, 403)
        assert.equal((await app.inject({ method: 'GET', url: '/api/runs/run-other' })).statusCode, 403)
      } finally {
        await app.close()
      }
    }
  )
})

test('DEMO_ALLOW_ALL_PROJECTS=true opens all projects when DEMO_PROJECT_SLUG is unset', async () => {
  await withEnv(
    { DEMO_READ_ONLY: 'true', DEMO_PROJECT_SLUG: undefined, DEMO_ALLOW_ALL_PROJECTS: 'true' },
    async () => {
      const app = Fastify()
      registerAuthGate(app, {
        insecureNoAuth: false,
        tokenSlug: async () => null,
        runSlug: async () => 'other-secret-proj'
      })
      app.get('/api/projects/:slug/health', async req => ({ auth: req.auth }))
      await app.register(sessionRoutes)
      try {
        const session = await app.inject({ method: 'GET', url: '/api/admin/session' })
        assert.equal(session.statusCode, 200)
        assert.equal(session.json().demoProjectSlug, undefined)

        const ok = await app.inject({ method: 'GET', url: '/api/projects/other-secret-proj/health' })
        assert.equal(ok.statusCode, 200)
        assert.deepEqual(ok.json().auth, { kind: 'demo' })
      } finally {
        await app.close()
      }
    }
  )
})

test('safeEqual is exact, length-independent, and non-blocking (< 150 ms for 100 comparisons)', () => {
  assert.equal(safeEqual('', ''), true)
  assert.equal(safeEqual('correct-horse', 'correct-horse'), true)
  assert.equal(safeEqual('correct-horse', 'correct-horsx'), false)
  assert.equal(safeEqual('short', 'much-longer-password'), false)
  assert.equal(safeEqual('unicode-żółć', 'unicode-żółć'), true)
  assert.equal(safeEqual('unicode-żółć', 'unicode-zolc'), false)

  const start = performance.now()
  for (let i = 0; i < 100; i++) {
    assert.equal(safeEqual(`pw-${i}`, `pw-${i}`), true)
  }
  const elapsedMs = performance.now() - start
  assert.ok(elapsedMs < 150, `expected 100 safeEqual calls in <150ms, got ${elapsedMs.toFixed(2)}ms`)
})

test('verifyMfaCode fails closed when MFA is disabled', async () => {
  const empty = makeFakeMfaStore(null)
  assert.equal(await isMfaEnabled(empty.store), false)
  assert.equal(await verifyMfaCode('123456', { store: empty.store }), false)
  assert.equal(await verifyMfaCodeDetailed('123456', { store: empty.store }), 'disabled')

  const disabledWithPending = makeFakeMfaStore({
    mfaEnabled: false,
    mfaSecret: new OTPAuth.Secret({ size: 20 }).base32,
    lastTotpStep: null
  })
  assert.equal(await isMfaEnabled(disabledWithPending.store), false)
  assert.equal(await verifyMfaCode('123456', { store: disabledWithPending.store }), false)
  assert.equal(await verifyMfaCodeDetailed('123456', { store: disabledWithPending.store }), 'disabled')
})

test('POST /api/admin/mfa/disable when MFA is off returns 400 without revoking sessions or wiping pending setup', async () => {
  await withEnv({ ADMIN_PASSWORD: 'test-admin-password', ENCRYPTION_KEY: '1'.repeat(64) }, async () => {
    mfaLimiter.reset()
    const pendingSecret = new OTPAuth.Secret({ size: 20 }).base32
    const fake = makeFakeMfaStore({
      mfaEnabled: false,
      mfaSecret: encryptIfNeeded(pendingSecret),
      lastTotpStep: null
    })
    const app = await buildMfaApp(fake.store)
    const tokenA = sessions.create().token
    const tokenB = sessions.create().token
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/disable',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { code: '123456' }
      })
      assert.equal(res.statusCode, 400)
      assert.equal(fake.getDisableCalls(), 0)
      assert.ok(fake.getRow()?.mfaSecret, 'pending secret must remain intact')
      assert.equal(sessions.validate(tokenB), true, 'other session must not be revoked')
    } finally {
      sessions.revoke(tokenA)
      sessions.revoke(tokenB)
      mfaLimiter.reset()
      await app.close()
    }
  })
})

test('POST /api/admin/mfa/setup requires ADMIN_PASSWORD re-verification', async () => {
  await withEnv({ ADMIN_PASSWORD: 'test-admin-password', ENCRYPTION_KEY: '1'.repeat(64) }, async () => {
    mfaLimiter.reset()
    const fake = makeFakeMfaStore(null)
    const app = await buildMfaApp(fake.store)
    const adminToken = sessions.create().token
    try {
      const missing = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/setup',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {}
      })
      assert.equal(missing.statusCode, 403)
      assert.equal(fake.getSaveCalls(), 0)

      const wrong = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/setup',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { password: 'wrong-password' }
      })
      assert.equal(wrong.statusCode, 403)
      assert.equal(fake.getSaveCalls(), 0)

      const ok = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/setup',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { password: 'test-admin-password' }
      })
      assert.equal(ok.statusCode, 200)
      assert.equal(ok.headers['cache-control'], 'no-store')
      assert.ok(ok.json().otpUri.startsWith('otpauth://totp/'))
      assert.match(fake.getRow()!.mfaSecret!, /^v1:[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/)
    } finally {
      sessions.revoke(adminToken)
      mfaLimiter.reset()
      await app.close()
    }
  })
})

test('MFA samples a single nowMs timestamp across a 30s boundary and persists last_totp_step atomically across instances', async () => {
  await withEnv({ ADMIN_PASSWORD: 'test-admin-password', ENCRYPTION_KEY: '1'.repeat(64) }, async () => {
    mfaLimiter.reset()
    // 1_700_000_009_999 ms is 1 ms before a 30s step boundary (1_700_000_010_000 ms).
    const firstNow = 1_700_000_009_999
    let calls = 0
    const tickingNow = () => {
      calls++
      return calls === 1 ? firstNow : firstNow + 20_000
    }

    let app2Now = firstNow + 30_000
    const fake = makeFakeMfaStore(null)
    const app1 = await buildMfaApp(fake.store, tickingNow)
    const app2 = await buildMfaApp(fake.store, () => app2Now)
    const adminToken = sessions.create().token
    try {
      const setup = await app1.inject({
        method: 'POST',
        url: '/api/admin/mfa/setup',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { password: 'test-admin-password' }
      })
      assert.equal(setup.statusCode, 200)
      const parsedUri = OTPAuth.URI.parse(setup.json().otpUri) as OTPAuth.TOTP
      const codeAtFirst = parsedUri.generate({ timestamp: firstNow })
      const expectedStep = Math.floor(firstNow / 30_000)

      // Reset call counter so enable sees firstNow on call 1 and +20s if it ever called now() twice.
      calls = 0
      const enabled = await app1.inject({
        method: 'POST',
        url: '/api/admin/mfa/enable',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { code: codeAtFirst }
      })
      assert.equal(enabled.statusCode, 200)
      assert.equal(calls, 1, 'enable must sample now() exactly once for validate and step')
      assert.equal(fake.getRow()?.mfaEnabled, true)
      assert.equal(fake.getRow()?.lastTotpStep, expectedStep)
      assert.equal(fake.claimCalls[0]?.opts.enable, true)

      // Second independent instance sharing only the store must reject replay of the same step.
      const replay = await verifyMfaCodeDetailed(codeAtFirst, { store: fake.store, now: () => firstNow })
      assert.equal(replay, 'replayed')
      assert.equal(await verifyMfaCode(codeAtFirst, { store: fake.store, now: () => firstNow }), false)

      // Older step is also rejected; next step succeeds and persists atomically.
      const prevCode = parsedUri.generate({ timestamp: firstNow - 30_000 })
      assert.equal(await verifyMfaCode(prevCode, { store: fake.store, now: () => firstNow }), false)

      const nextCode = parsedUri.generate({ timestamp: firstNow + 30_000 })
      assert.equal(await verifyMfaCode(nextCode, { store: fake.store, now: () => firstNow + 30_000 }), true)
      assert.equal(fake.getRow()?.lastTotpStep, expectedStep + 1)

      // Disable on app2 rejects already-used code, accepts the next step (+1 within window=1).
      const badDisable = await app2.inject({
        method: 'POST',
        url: '/api/admin/mfa/disable',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { code: nextCode }
      })
      assert.equal(badDisable.statusCode, 403)

      const okDisable = await app2.inject({
        method: 'POST',
        url: '/api/admin/mfa/disable',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { code: parsedUri.generate({ timestamp: firstNow + 60_000 }) }
      })
      assert.equal(okDisable.statusCode, 200)
      assert.equal(fake.getRow()?.mfaEnabled, false)
      assert.equal(fake.getRow()?.mfaSecret, null)
    } finally {
      sessions.revoke(adminToken)
      mfaLimiter.reset()
      await app1.close()
      await app2.close()
    }
  })
})

test('routes/mfa returns 500 when stored MFA secret cannot be decrypted (distinguished from wrong code)', async () => {
  await withEnv({ ADMIN_PASSWORD: 'test-admin-password', ENCRYPTION_KEY: '1'.repeat(64) }, async () => {
    mfaLimiter.reset()
    const secret = makeTotp(new OTPAuth.Secret({ size: 20 }).base32).secret.base32
    const encryptedWithOldKey = withEnv({ ENCRYPTION_KEY: '9'.repeat(64) }, () => encryptIfNeeded(secret)!)
    const fake = makeFakeMfaStore({
      mfaEnabled: true,
      mfaSecret: encryptedWithOldKey,
      lastTotpStep: null
    })
    const app = await buildMfaApp(fake.store)
    const adminToken = sessions.create().token
    try {
      const disableRes = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/disable',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { code: '123456' }
      })
      assert.equal(disableRes.statusCode, 500)

      assert.equal(await verifyMfaCodeDetailed('123456', { store: fake.store }), 'decrypt_error')

      // Enable decrypt failure applies when MFA is pending (not yet enabled).
      fake.setRow({ mfaEnabled: false, mfaSecret: encryptedWithOldKey, lastTotpStep: null })
      const enableRes = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/enable',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { code: '123456' }
      })
      assert.equal(enableRes.statusCode, 500)
    } finally {
      sessions.revoke(adminToken)
      mfaLimiter.reset()
      await app.close()
    }
  })
})

test('crypto supports v1 ciphertext, legacy unversioned ciphertext, ENCRYPTION_KEY_PREVIOUS rotation, and decryptStoredSecret', () => {
  const keyA = 'a'.repeat(64)
  const keyB = 'b'.repeat(64)
  const keyC = 'c'.repeat(64)

  withEnv({ ENCRYPTION_KEY: keyA, ENCRYPTION_KEY_PREVIOUS: undefined }, () => {
    const v1 = encryptIfNeeded('top-secret')!
    assert.match(v1, /^v1:[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/)
    assert.equal(isEncrypted(v1), true)
    assert.equal(decryptIfNeeded(v1), 'top-secret')

    const legacy = legacyEncrypt('legacy-secret', keyA)
    assert.equal(isEncrypted(legacy), true)
    assert.equal(decryptIfNeeded(legacy), 'legacy-secret')

    // Rotate to keyB with keyA kept as ENCRYPTION_KEY_PREVIOUS.
    withEnv({ ENCRYPTION_KEY: keyB, ENCRYPTION_KEY_PREVIOUS: keyA }, () => {
      assert.equal(decryptIfNeeded(v1), 'top-secret')
      assert.equal(decryptIfNeeded(legacy), 'legacy-secret')
      assert.deepEqual(decryptStoredSecret(v1), { status: 'ok', value: 'top-secret' })
      assert.deepEqual(decryptStoredSecret(null), { status: 'absent', value: null })
      assert.deepEqual(decryptStoredSecret(''), { status: 'absent', value: null })
      assert.deepEqual(decryptStoredSecret('https://hooks.slack.com/plain'), {
        status: 'ok',
        value: 'https://hooks.slack.com/plain'
      })
      const rotated = encryptIfNeeded('new-secret')!
      assert.match(rotated, /^v1:/)
      assert.equal(decryptIfNeeded(rotated), 'new-secret')
    })

    // Neither key matches -> returns null / status: 'error'.
    withEnv({ ENCRYPTION_KEY: keyB, ENCRYPTION_KEY_PREVIOUS: keyC }, () => {
      assert.equal(decryptIfNeeded(v1), null)
      assert.equal(decryptIfNeeded(legacy), null)
      assert.equal(decryptStoredSecret(v1).status, 'error')
    })
  })
})

test('validateEncryptionConfig enforces ENCRYPTION_KEY in prod and non-test deployments with ADMIN_PASSWORD', () => {
  const validKey = 'f'.repeat(64)

  // Production refuses missing key even without ADMIN_PASSWORD
  assert.equal(validateEncryptionConfig({ NODE_ENV: 'production' }).ok, false)

  // Non-prod with ADMIN_PASSWORD refuses missing key unless opted out or NODE_ENV=test
  assert.equal(validateEncryptionConfig({ NODE_ENV: 'development', ADMIN_PASSWORD: 'pw' }).ok, false)
  assert.equal(validateEncryptionConfig({ ADMIN_PASSWORD: 'pw' }).ok, false)

  // Opt-out and NODE_ENV=test allow missing key with warning
  const optOut = validateEncryptionConfig({
    NODE_ENV: 'development',
    ADMIN_PASSWORD: 'pw',
    TESTPULSE_ALLOW_PLAINTEXT_SECRETS: 'true'
  })
  assert.equal(optOut.ok, true)
  if (optOut.ok) assert.ok(optOut.warning)

  const testEnv = validateEncryptionConfig({ NODE_ENV: 'test', ADMIN_PASSWORD: 'pw' })
  assert.equal(testEnv.ok, true)
  if (testEnv.ok) assert.ok(testEnv.warning)

  // Production ignores TESTPULSE_ALLOW_PLAINTEXT_SECRETS
  assert.equal(
    validateEncryptionConfig({
      NODE_ENV: 'production',
      ADMIN_PASSWORD: 'pw',
      TESTPULSE_ALLOW_PLAINTEXT_SECRETS: 'true'
    }).ok,
    false
  )

  // Valid key succeeds; malformed primary or previous key fails
  assert.deepEqual(validateEncryptionConfig({ NODE_ENV: 'production', ENCRYPTION_KEY: validKey }), { ok: true })
  assert.equal(validateEncryptionConfig({ NODE_ENV: 'production', ENCRYPTION_KEY: 'bad' }).ok, false)
  assert.equal(
    validateEncryptionConfig({ NODE_ENV: 'production', ENCRYPTION_KEY: validKey, ENCRYPTION_KEY_PREVIOUS: 'bad' }).ok,
    false
  )
  assert.deepEqual(
    validateEncryptionConfig({ NODE_ENV: 'production', ENCRYPTION_KEY: validKey, ENCRYPTION_KEY_PREVIOUS: validKey }),
    { ok: true }
  )
})

test('POST /api/admin/mfa/setup locks out after 5 wrong passwords and 409 does not reset mfaLimiter failures', async () => {
  await withEnv({ ADMIN_PASSWORD: 'test-admin-password', ENCRYPTION_KEY: '1'.repeat(64) }, async () => {
    mfaLimiter.reset()
    const secret = new OTPAuth.Secret({ size: 20 }).base32
    const fake = makeFakeMfaStore({
      mfaEnabled: true,
      mfaSecret: encryptIfNeeded(secret),
      lastTotpStep: null
    })
    const app = await buildMfaApp(fake.store)
    const adminToken = sessions.create().token
    try {
      // 1. Wrong password guesses on /mfa/setup lock out the caller's IP (5 failures -> 403, 6th -> 429).
      const ipSetup = '198.51.100.10'
      for (let i = 0; i < 5; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/admin/mfa/setup',
          remoteAddress: ipSetup,
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { password: 'wrong-password' }
        })
        assert.equal(res.statusCode, 403)
      }
      const lockedSetup = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/setup',
        remoteAddress: ipSetup,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { password: 'test-admin-password' }
      })
      assert.equal(lockedSetup.statusCode, 429)

      // 2. Calling /mfa/setup with the right password while MFA is enabled (409) must NOT clear /mfa/disable failures.
      const ipBypass = '198.51.100.11'
      for (let i = 0; i < 4; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/admin/mfa/disable',
          remoteAddress: ipBypass,
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { code: '000000' }
        })
        assert.equal(res.statusCode, 403)
      }
      const setupWhileEnabled = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/setup',
        remoteAddress: ipBypass,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { password: 'test-admin-password' }
      })
      assert.equal(setupWhileEnabled.statusCode, 409)
      assert.equal(mfaLimiter.retryAfter(ipBypass), 0)

      // The 5th wrong TOTP guess must trip the per-IP lock (retryAfter > 0) and the next request returns 429.
      const fifthGuess = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/disable',
        remoteAddress: ipBypass,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { code: '000000' }
      })
      assert.equal(fifthGuess.statusCode, 403)
      assert.ok(mfaLimiter.retryAfter(ipBypass) > 0, '5th wrong TOTP guess must lock IP without reset by /mfa/setup')
      const sixthGuess = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/disable',
        remoteAddress: ipBypass,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { code: '000000' }
      })
      assert.equal(sixthGuess.statusCode, 429)

      // 3. POST /api/admin/mfa/enable rejects already-enabled MFA with 409 (fresh IP).
      const enableWhileEnabled = await app.inject({
        method: 'POST',
        url: '/api/admin/mfa/enable',
        remoteAddress: '198.51.100.12',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { code: '000000' }
      })
      assert.equal(enableWhileEnabled.statusCode, 409)
    } finally {
      sessions.revoke(adminToken)
      mfaLimiter.reset()
      await app.close()
    }
  })
})

test('resolveDigestWebhook distinguishes undecryptable webhook URL (500) from absent URL (400)', () => {
  const keyA = 'a'.repeat(64)
  const keyB = 'b'.repeat(64)
  const url = 'https://hooks.slack.com/services/T000/B000/XXXX'

  const encryptedWithA = withEnv({ ENCRYPTION_KEY: keyA, ENCRYPTION_KEY_PREVIOUS: undefined }, () => encryptIfNeeded(url)!)

  withEnv({ ENCRYPTION_KEY: keyB, ENCRYPTION_KEY_PREVIOUS: undefined }, () => {
    const absentNull = resolveDigestWebhook(null)
    assert.equal(absentNull.ok, false)
    if (!absentNull.ok) assert.equal(absentNull.status, 400)

    const absentEmpty = resolveDigestWebhook('')
    assert.equal(absentEmpty.ok, false)
    if (!absentEmpty.ok) assert.equal(absentEmpty.status, 400)

    const undecryptable = resolveDigestWebhook(encryptedWithA)
    assert.equal(undecryptable.ok, false)
    if (!undecryptable.ok) {
      assert.equal(undecryptable.status, 500)
      assert.match(undecryptable.error, /cannot be decrypted/i)
    }
  })

  withEnv({ ENCRYPTION_KEY: keyB, ENCRYPTION_KEY_PREVIOUS: keyA }, () => {
    assert.deepEqual(resolveDigestWebhook(encryptedWithA), { ok: true, url })
  })
})

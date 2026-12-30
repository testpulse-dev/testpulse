import type { FastifyInstance, FastifyReply } from 'fastify'
import { requireAdmin } from '../gate.js'
import { mfaLimiter, safeEqual } from '../limiter.js'
import { sessions } from '../session.js'
import * as OTPAuth from 'otpauth'
import QRCode from 'qrcode'
import { and, eq, isNull, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { adminSettings } from '../db/schema.js'
import { decryptStoredSecret, encryptIfNeeded } from '../crypto.js'

const ISSUER = 'Testpulse'
const SINGLETON = 1
const codeSchema = z.object({ code: z.string().regex(/^\d{6}$/, '6-digit code required') })
const setupSchema = z.object({ password: z.string().min(1).max(512) })

export interface AdminSettingsRow {
  mfaEnabled: boolean
  mfaSecret: string | null
  lastTotpStep: number | null
}

export interface ClaimTotpStepOptions {
  enable?: boolean
  requireEnabled?: boolean
  requireSecret?: string
  now: Date
}

export interface MfaStore {
  getSettings: () => Promise<AdminSettingsRow | null>
  ensureSettings: () => Promise<AdminSettingsRow>
  savePendingSecret: (encryptedSecret: string | null, now: Date) => Promise<boolean>
  claimTotpStep: (step: number, opts: ClaimTotpStepOptions) => Promise<boolean>
  disableMfa: (now: Date) => Promise<void>
}

export interface MfaDeps {
  store?: MfaStore
  now?: () => number
}

const defaultMfaStore: MfaStore = {
  async getSettings() {
    const rows = await db
      .select({
        mfaEnabled: adminSettings.mfaEnabled,
        mfaSecret: adminSettings.mfaSecret,
        lastTotpStep: adminSettings.lastTotpStep
      })
      .from(adminSettings)
      .where(eq(adminSettings.singleton, SINGLETON))
      .limit(1)
    return rows[0] ?? null
  },
  async ensureSettings() {
    const [created] = await db
      .insert(adminSettings)
      .values({ singleton: SINGLETON, mfaEnabled: false })
      .onConflictDoNothing({ target: adminSettings.singleton })
      .returning({
        mfaEnabled: adminSettings.mfaEnabled,
        mfaSecret: adminSettings.mfaSecret,
        lastTotpStep: adminSettings.lastTotpStep
      })
    if (created) return created
    const existing = await defaultMfaStore.getSettings()
    if (!existing) throw new Error('admin_settings singleton row unavailable')
    return existing
  },
  async savePendingSecret(encryptedSecret, now) {
    const rows = await db
      .insert(adminSettings)
      .values({ singleton: SINGLETON, mfaSecret: encryptedSecret, mfaEnabled: false, lastTotpStep: null, updatedAt: now })
      .onConflictDoUpdate({
        target: adminSettings.singleton,
        set: { mfaSecret: encryptedSecret, mfaEnabled: false, lastTotpStep: null, updatedAt: now },
        setWhere: eq(adminSettings.mfaEnabled, false)
      })
      .returning({ singleton: adminSettings.singleton })
    return rows.length === 1
  },
  async claimTotpStep(step, opts) {
    const conditions = [
      eq(adminSettings.singleton, SINGLETON),
      or(isNull(adminSettings.lastTotpStep), lt(adminSettings.lastTotpStep, step))
    ]
    if (opts.requireEnabled) conditions.push(eq(adminSettings.mfaEnabled, true))
    if (opts.requireSecret !== undefined) conditions.push(eq(adminSettings.mfaSecret, opts.requireSecret))
    const rows = await db
      .update(adminSettings)
      .set({
        lastTotpStep: step,
        updatedAt: opts.now,
        ...(opts.enable ? { mfaEnabled: true } : {})
      })
      .where(and(...conditions))
      .returning({ singleton: adminSettings.singleton })
    return rows.length === 1
  },
  async disableMfa(now) {
    await db
      .update(adminSettings)
      .set({ mfaEnabled: false, mfaSecret: null, updatedAt: now })
      .where(eq(adminSettings.singleton, SINGLETON))
  }
}

function bearerToken(header: string | undefined): string | null {
  return header && header.startsWith('Bearer ') ? header.slice(7).trim() : null
}

export async function isMfaEnabled(store: MfaStore = defaultMfaStore): Promise<boolean> {
  const settings = await store.getSettings()
  return Boolean(settings && settings.mfaEnabled && settings.mfaSecret)
}

function buildTotp(secret: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({
    issuer: ISSUER,
    label: 'admin',
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secret)
  })
}

export type MfaVerifyResult = 'ok' | 'disabled' | 'decrypt_error' | 'invalid' | 'replayed'

/**
 * Validates a 6-digit TOTP code against the active secret using a single sampled timestamp
 * and atomically persists last_totp_step for cross-restart / multi-replica replay protection.
 * Fails closed ('disabled') when MFA is not enabled.
 */
export async function verifyMfaCodeDetailed(
  code: string | undefined,
  deps: MfaDeps = {}
): Promise<MfaVerifyResult> {
  const store = deps.store ?? defaultMfaStore
  const now = deps.now ?? Date.now
  const settings = await store.getSettings()
  if (!settings || !settings.mfaEnabled || !settings.mfaSecret) return 'disabled'
  if (!code || !/^\d{6}$/.test(code)) return 'invalid'

  const decrypted = decryptStoredSecret(settings.mfaSecret)
  if (decrypted.status !== 'ok') return 'decrypt_error'

  const nowMs = now()
  const delta = buildTotp(decrypted.value).validate({ token: code, window: 1, timestamp: nowMs })
  if (delta === null) return 'invalid'
  const step = Math.floor(nowMs / 30_000) + delta
  const claimed = await store.claimTotpStep(step, {
    requireEnabled: true,
    requireSecret: settings.mfaSecret,
    now: new Date(nowMs)
  })
  return claimed ? 'ok' : 'replayed'
}

/** Fail-closed boolean wrapper around verifyMfaCodeDetailed. */
export async function verifyMfaCode(code: string | undefined, deps: MfaDeps = {}): Promise<boolean> {
  return (await verifyMfaCodeDetailed(code, deps)) === 'ok'
}

/** A code is six digits, so guessing it must be limited here, isolated from the public login global lock. */
function lockedOut(ip: string, reply: FastifyReply): boolean {
  const retry = mfaLimiter.retryAfter(ip)
  if (retry <= 0) return false
  reply.header('retry-after', String(retry)).code(429)
  return true
}

const LOCKED = { error: 'Too many failed attempts. Try again later.' }

export async function mfaRoutes(app: FastifyInstance, opts: MfaDeps = {}) {
  const store = opts.store ?? defaultMfaStore
  const now = opts.now ?? Date.now

  app.get('/api/admin/mfa/status', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const settings = await store.getSettings()
    return { enabled: Boolean(settings?.mfaEnabled) }
  })

  app.post('/api/admin/mfa/setup', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    if (lockedOut(req.ip, reply)) return LOCKED
    reply.header('cache-control', 'no-store')

    const adminPw = process.env.ADMIN_PASSWORD
    if (!adminPw) { reply.code(503); return { error: 'ADMIN_PASSWORD is not configured on this server' } }
    const parsed = setupSchema.safeParse(req.body ?? {})
    if (!parsed.success || !safeEqual(parsed.data.password, adminPw)) {
      mfaLimiter.recordFailure(req.ip)
      reply.code(403)
      return { error: 'Admin password required to set up MFA' }
    }

    // Re-running setup replaces the secret and switches MFA off; never allow that while it protects the account.
    if (await isMfaEnabled(store)) {
      reply.code(409)
      return { error: 'MFA is already enabled. Disable it (with a valid code) before setting it up again.' }
    }

    const secret = new OTPAuth.Secret({ size: 20 }).base32
    const totp = buildTotp(secret)
    const otpUri = totp.toString()
    const qrPng = await QRCode.toDataURL(otpUri, { width: 256 })

    const encrypted = encryptIfNeeded(secret)
    const saved = await store.savePendingSecret(encrypted, new Date(now()))
    if (!saved) {
      reply.code(409)
      return { error: 'MFA is already enabled. Disable it (with a valid code) before setting it up again.' }
    }

    return {
      otpUri,
      qrPng,
      warning: 'Scan in Authenticator, then POST /mfa/enable with a 6-digit code to activate. MFA is not active until then.'
    }
  })

  app.post('/api/admin/mfa/enable', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    if (lockedOut(req.ip, reply)) return LOCKED
    const parsed = codeSchema.safeParse(req.body ?? {})
    if (!parsed.success) { reply.code(400); return { error: 'valid 6-digit code required' } }

    const settings = await store.ensureSettings()
    if (settings.mfaEnabled) { reply.code(409); return { error: 'MFA is already enabled' } }
    if (!settings.mfaSecret) { reply.code(400); return { error: 'run /mfa/setup first' } }

    const decrypted = decryptStoredSecret(settings.mfaSecret)
    if (decrypted.status !== 'ok') {
      req.log.error('stored MFA secret could not be decrypted; check ENCRYPTION_KEY')
      reply.code(500)
      return { error: 'MFA secret could not be decrypted' }
    }

    const nowMs = now()
    const delta = buildTotp(decrypted.value).validate({ token: parsed.data.code, window: 1, timestamp: nowMs })
    if (delta === null) {
      mfaLimiter.recordFailure(req.ip)
      reply.code(403)
      return { error: 'Invalid code — secret stays inactive' }
    }
    const step = Math.floor(nowMs / 30_000) + delta
    const claimed = await store.claimTotpStep(step, {
      enable: true,
      requireSecret: settings.mfaSecret,
      now: new Date(nowMs)
    })
    if (!claimed) {
      mfaLimiter.recordFailure(req.ip)
      reply.code(403)
      return { error: 'Code already used — wait for the next code' }
    }
    mfaLimiter.recordSuccess(req.ip)
    sessions.revokeOthers(bearerToken(req.headers.authorization))
    return { enabled: true }
  })

  app.post('/api/admin/mfa/disable', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    if (lockedOut(req.ip, reply)) return LOCKED

    if (!(await isMfaEnabled(store))) {
      reply.code(400)
      return { error: 'MFA is not enabled' }
    }

    const parsed = codeSchema.safeParse(req.body ?? {})
    if (!parsed.success) { reply.code(400); return { error: 'valid 6-digit code required' } }

    const result = await verifyMfaCodeDetailed(parsed.data.code, { store, now })
    if (result === 'disabled') {
      reply.code(400)
      return { error: 'MFA is not enabled' }
    }
    if (result === 'decrypt_error') {
      req.log.error('stored MFA secret could not be decrypted; check ENCRYPTION_KEY')
      reply.code(500)
      return { error: 'MFA secret could not be decrypted' }
    }
    if (result !== 'ok') {
      mfaLimiter.recordFailure(req.ip)
      reply.code(403)
      return { error: result === 'replayed' ? 'Code already used — wait for the next code' : 'MFA code required to disable' }
    }
    mfaLimiter.recordSuccess(req.ip)

    await store.disableMfa(new Date(now()))
    sessions.revokeOthers(bearerToken(req.headers.authorization))
    return { enabled: false }
  })
}

import type { FastifyInstance, FastifyReply } from 'fastify'
import { requireAdmin } from '../gate.js'
import { mfaLimiter } from '../limiter.js'
import { sessions } from '../session.js'
import * as OTPAuth from 'otpauth'
import QRCode from 'qrcode'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { adminSettings } from '../db/schema.js'
import { encryptIfNeeded, decryptIfNeeded } from '../crypto.js'

const ISSUER = 'Testpulse'
const SINGLETON = 1
const codeSchema = z.object({ code: z.string().regex(/^\d{6}$/, '6-digit code required') })

function bearerToken(header: string | undefined): string | null {
  return header && header.startsWith('Bearer ') ? header.slice(7).trim() : null
}

async function getSettings() {
  const rows = await db.select().from(adminSettings).where(eq(adminSettings.singleton, SINGLETON)).limit(1)
  return rows[0] ?? null
}

async function ensureSettings() {
  const [created] = await db
    .insert(adminSettings)
    .values({ singleton: SINGLETON, mfaEnabled: 'false' })
    .onConflictDoNothing({ target: adminSettings.singleton })
    .returning()
  if (created) return created
  const existing = await getSettings()
  if (!existing) throw new Error('admin_settings singleton row unavailable')
  return existing
}

export async function isMfaEnabled(): Promise<boolean> {
  const settings = await getSettings()
  return Boolean(settings && settings.mfaEnabled === 'true' && settings.mfaSecret)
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

let lastAcceptedStep = -1 // a TOTP code may be used once (replay protection); single-instance memory is enough

/** Verify a code against the active secret. Returns false when MFA is enabled and the code is wrong or reused. */
export async function verifyMfaCode(code: string | undefined): Promise<boolean> {
  const settings = await getSettings()
  if (!settings || settings.mfaEnabled !== 'true' || !settings.mfaSecret) return true
  if (!code || !/^\d{6}$/.test(code)) return false

  const secret = decryptIfNeeded(settings.mfaSecret)
  if (!secret) return false

  const delta = buildTotp(secret).validate({ token: code, window: 1 })
  if (delta === null) return false
  const step = Math.floor(Date.now() / 30_000) + delta
  if (step <= lastAcceptedStep) return false
  lastAcceptedStep = step
  return true
}

/** A code is six digits, so guessing it must be limited here, isolated from the public login global lock. */
function lockedOut(ip: string, reply: FastifyReply): boolean {
  const retry = mfaLimiter.retryAfter(ip)
  if (retry <= 0) return false
  reply.header('retry-after', String(retry)).code(429)
  return true
}

const LOCKED = { error: 'Too many failed attempts. Try again later.' }

export async function mfaRoutes(app: FastifyInstance) {
  app.get('/api/admin/mfa/status', async () => {
    const settings = await getSettings()
    return { enabled: settings?.mfaEnabled === 'true' }
  })

  app.post('/api/admin/mfa/setup', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    reply.header('cache-control', 'no-store')
    // Re-running setup replaces the secret and switches MFA off; never allow that while it protects the account.
    if (await isMfaEnabled()) { reply.code(409); return { error: 'MFA is already enabled. Disable it (with a valid code) before setting it up again.' } }

    const secret = new OTPAuth.Secret({ size: 20 }).base32
    const totp = buildTotp(secret)
    const otpUri = totp.toString()
    const qrPng = await QRCode.toDataURL(otpUri, { width: 256 })

    const encrypted = encryptIfNeeded(secret)
    const now = new Date()
    await db
      .insert(adminSettings)
      .values({ singleton: SINGLETON, mfaSecret: encrypted, mfaEnabled: 'false', updatedAt: now })
      .onConflictDoUpdate({
        target: adminSettings.singleton,
        set: { mfaSecret: encrypted, mfaEnabled: 'false', updatedAt: now }
      })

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

    const settings = await ensureSettings()
    if (!settings.mfaSecret) { reply.code(400); return { error: 'run /mfa/setup first' } }

    const secret = decryptIfNeeded(settings.mfaSecret)
    if (!secret) { reply.code(500); return { error: 'decrypt failed' } }

    const delta = buildTotp(secret).validate({ token: parsed.data.code, window: 1 })
    if (delta === null) {
      mfaLimiter.recordFailure(req.ip)
      reply.code(403)
      return { error: 'Invalid code — secret stays inactive' }
    }
    const step = Math.floor(Date.now() / 30_000) + delta
    if (step <= lastAcceptedStep) {
      mfaLimiter.recordFailure(req.ip)
      reply.code(403)
      return { error: 'Code already used — wait for the next code' }
    }
    lastAcceptedStep = step
    mfaLimiter.recordSuccess(req.ip)

    await db.update(adminSettings).set({ mfaEnabled: 'true', updatedAt: new Date() }).where(eq(adminSettings.singleton, SINGLETON))
    sessions.revokeOthers(bearerToken(req.headers.authorization))
    return { enabled: true }
  })

  app.post('/api/admin/mfa/disable', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    if (lockedOut(req.ip, reply)) return LOCKED
    const parsed = codeSchema.safeParse(req.body ?? {})
    if (!parsed.success) { reply.code(400); return { error: 'valid 6-digit code required' } }

    if (!(await verifyMfaCode(parsed.data.code))) {
      mfaLimiter.recordFailure(req.ip)
      reply.code(403)
      return { error: 'MFA code required to disable' }
    }
    mfaLimiter.recordSuccess(req.ip)
    lastAcceptedStep = -1

    await db.update(adminSettings).set({ mfaEnabled: 'false', mfaSecret: null, updatedAt: new Date() }).where(eq(adminSettings.singleton, SINGLETON))
    sessions.revokeOthers(bearerToken(req.headers.authorization))
    return { enabled: false }
  })
}

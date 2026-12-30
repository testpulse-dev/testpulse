import { createHmac, randomBytes, timingSafeEqual } from 'crypto'

/** Constant-time, length-independent string comparison using an ephemeral per-call HMAC-SHA256 key (non-blocking). */
export function safeEqual(a: string, b: string): boolean {
  const key = randomBytes(32)
  const ha = createHmac('sha256', key).update(a, 'utf8').digest()
  const hb = createHmac('sha256', key).update(b, 'utf8').digest()
  return timingSafeEqual(ha, hb)
}

interface Bucket { count: number; windowStart: number; lockedUntil: number }

/**
 * Failed-login limiter. Per-IP bucket stops a single client; a global bucket stops a distributed
 * brute force of the single admin password / 6-digit TOTP code (at the cost that sustained failed
 * attempts from anywhere can temporarily lock the login endpoint, which is the intended trade-off).
 */
export class FailureLimiter {
  private buckets = new Map<string, Bucket>()
  constructor(
    private readonly perIpMax = 5,
    private readonly globalMax = 20,
    private readonly windowMs = 15 * 60_000,
    private readonly lockMs = 15 * 60_000,
    private readonly now: () => number = Date.now
  ) {}

  private bucket(key: string): Bucket {
    const t = this.now()
    let b = this.buckets.get(key)
    if (!b || t - b.windowStart > this.windowMs) {
      b = { count: 0, windowStart: t, lockedUntil: b && b.lockedUntil > t ? b.lockedUntil : 0 }
      this.buckets.set(key, b)
    }
    return b
  }

  /** Seconds until the caller may retry, or 0 when allowed. Read-only: never allocates buckets for unseen IPs. */
  retryAfter(ip: string): number {
    const t = this.now()
    const ipBucket = this.buckets.get(`ip:${ip}`)
    const globalBucket = this.buckets.get('global')
    const until = Math.max(ipBucket?.lockedUntil ?? 0, globalBucket?.lockedUntil ?? 0)
    return until > t ? Math.ceil((until - t) / 1000) : 0
  }

  recordFailure(ip: string): void {
    const t = this.now()
    const perIp = this.bucket(`ip:${ip}`)
    perIp.count++
    if (perIp.count >= this.perIpMax) perIp.lockedUntil = t + this.lockMs
    const global = this.bucket('global')
    global.count++
    if (global.count >= this.globalMax) global.lockedUntil = t + this.lockMs
    this.guardMemory()
  }

  /** Memory guard against IP-spray. The global bucket survives, so spraying addresses cannot lift the global lock. */
  private guardMemory(): void {
    if (this.buckets.size <= 10_000) return
    const global = this.buckets.get('global')
    this.buckets.clear()
    if (global) this.buckets.set('global', global)
  }

  recordSuccess(ip: string): void {
    this.buckets.delete(`ip:${ip}`)
  }

  /** Forget every counter and lock (used by tests). */
  reset(): void {
    this.buckets.clear()
  }
}

export const loginLimiter = new FailureLimiter()
/** Separate limiter for authenticated MFA management routes so failed attempts cannot trip the public login global lock. */
export const mfaLimiter = new FailureLimiter()

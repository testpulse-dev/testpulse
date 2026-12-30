const KEY = 'tp-session'

/** The session token lives in sessionStorage only: cleared when the tab closes, never persisted to disk. */
export function getSessionToken(): string | null {
  try { return sessionStorage.getItem(KEY) } catch { return null }
}

export function setSessionToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(KEY, token)
    else sessionStorage.removeItem(KEY)
  } catch { /* storage unavailable: the user simply has to log in again */ }
}

/** Remove the old plaintext password an earlier version kept in localStorage. */
export function purgeLegacyCredentials(): void {
  try {
    localStorage.removeItem('tp-admin-pw')
    sessionStorage.removeItem('tp-admin-mfa')
  } catch { /* ignore */ }
}

export const AUTH_EXPIRED_EVENT = 'tp-auth-expired'

const AUTH_FETCH_PATCHED = Symbol.for('testpulse.authFetchPatched')

/** True only when `input` resolves to the exact same origin and an `/api/` pathname. */
export function isSameOriginApiRequest(input: RequestInfo | URL, origin: string): { match: boolean; pathname: string } {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  try {
    const parsed = new URL(raw, origin)
    return {
      match: parsed.origin === origin && parsed.pathname.startsWith('/api/'),
      pathname: parsed.pathname
    }
  } catch {
    return { match: false, pathname: '' }
  }
}

/** Attach the session token to same-origin /api calls and surface expired sessions to the UI. Idempotent. */
export function installAuthFetch(): void {
  const current = window.fetch as typeof window.fetch & { [AUTH_FETCH_PATCHED]?: boolean }
  if (current[AUTH_FETCH_PATCHED]) return
  const original = current.bind(window)
  const wrapped: typeof window.fetch & { [AUTH_FETCH_PATCHED]?: boolean } = async (input, init) => {
    const { match, pathname } = isSameOriginApiRequest(input, window.location.origin)
    if (!match) return original(input, init)

    const token = getSessionToken()
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (token && !headers.has('authorization')) headers.set('authorization', `Bearer ${token}`)
    const res = await original(input, { ...init, headers })
    if (res.status === 401 && !pathname.startsWith('/api/admin/login') && !pathname.startsWith('/api/admin/session')) {
      setSessionToken(null)
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT))
    }
    return res
  }
  wrapped[AUTH_FETCH_PATCHED] = true
  window.fetch = wrapped
}

export interface LoginResult { ok: boolean; mfaRequired?: boolean; error?: string }

export async function login(password: string, code?: string): Promise<LoginResult> {
  const res = await fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password, code: code || undefined })
  })
  const data = await res.json().catch(() => ({})) as { token?: string; mfaRequired?: boolean; error?: string }
  if (res.ok && data.token) { setSessionToken(data.token); return { ok: true } }
  if (res.status === 401 && data.mfaRequired) return { ok: false, mfaRequired: true }
  if (res.status === 429) return { ok: false, error: 'Too many failed attempts — try again in a few minutes.' }
  return { ok: false, error: data.error ?? 'Login failed' }
}

export async function logout(): Promise<void> {
  try { await fetch('/api/admin/logout', { method: 'POST' }) } catch { /* ignore */ }
  setSessionToken(null)
}

export interface SessionState {
  configured: boolean
  authenticated: boolean
  demoReadOnly?: boolean
  demoProjectSlug?: string
  networkError?: boolean
}

export const DEFAULT_DEMO_PROJECT_SLUG = 'demo-acme-bank'

export function isDemoReadOnly(session: SessionState | null | undefined): boolean {
  return session?.demoReadOnly === true
}

export function canEnterDashboard(session: SessionState | null | undefined): boolean {
  return session?.authenticated === true || isDemoReadOnly(session)
}

export function resolveDemoProjectSlug(session: SessionState | null | undefined): string {
  return session?.demoProjectSlug?.trim() || DEFAULT_DEMO_PROJECT_SLUG
}

export function initialViewForSession(session: SessionState | null | undefined): 'about' | 'dashboard' {
  return isDemoReadOnly(session) || session?.authenticated === true ? 'dashboard' : 'about'
}

export function shouldShowAdminFeatures(session: SessionState | null | undefined): boolean {
  return session?.authenticated === true && !isDemoReadOnly(session)
}

export interface RequestGuard<K> {
  readonly key: K | null
  readonly generation: number
  isCurrent(): boolean
}

export interface RequestScope<K = string> {
  currentKey(): K | null
  select(key: K | null): RequestGuard<K>
  capture(): RequestGuard<K>
  beginFetch(guard?: RequestGuard<K>): { controller: AbortController; isCurrent: () => boolean }
  dispose(): void
}

/**
 * Tracks a selected key + monotonic generation + active fetch AbortController so stale async responses
 * and mutations targeting an earlier selection or unmounted view are ignored.
 */
export function createRequestScope<K = string>(): RequestScope<K> {
  let key: K | null = null
  let generation = 0
  let fetchSeq = 0
  let activeFetch: AbortController | null = null

  const makeGuard = (capturedKey: K | null, capturedGen: number): RequestGuard<K> => ({
    key: capturedKey,
    generation: capturedGen,
    isCurrent: () => generation === capturedGen && key === capturedKey
  })

  return {
    currentKey: () => key,
    select(nextKey: K | null) {
      activeFetch?.abort()
      activeFetch = null
      key = nextKey
      generation++
      fetchSeq++
      return makeGuard(key, generation)
    },
    capture() {
      return makeGuard(key, generation)
    },
    beginFetch(guard) {
      activeFetch?.abort()
      const controller = new AbortController()
      activeFetch = controller
      const seq = ++fetchSeq
      const expectedKey = guard ? guard.key : key
      const expectedGen = guard ? guard.generation : generation
      return {
        controller,
        isCurrent: () =>
          !controller.signal.aborted &&
          seq === fetchSeq &&
          generation === expectedGen &&
          key === expectedKey
      }
    },
    dispose() {
      activeFetch?.abort()
      activeFetch = null
      key = null
      generation++
      fetchSeq++
    }
  }
}

export async function checkSession(): Promise<SessionState> {
  try {
    const res = await fetch('/api/admin/session')
    if (!res.ok) return { configured: false, authenticated: false, networkError: true }
    return await res.json() as SessionState
  } catch {
    return { configured: false, authenticated: false, networkError: true }
  }
}

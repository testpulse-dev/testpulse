import test from 'node:test'
import assert from 'node:assert/strict'
import { installAuthFetch, isSameOriginApiRequest, setSessionToken } from '../src/auth.js'
import { computeHealthDelta, formatMs } from '../src/format.js'

test('isSameOriginApiRequest allows same-origin /api/ and blocks external origins and protocol-relative URLs', () => {
  const origin = 'https://app.testpulse.dev'
  assert.equal(isSameOriginApiRequest('/api/projects', origin).match, true)
  assert.equal(isSameOriginApiRequest('https://app.testpulse.dev/api/runs', origin).match, true)
  assert.equal(isSameOriginApiRequest(new URL('https://app.testpulse.dev/api/runs'), origin).match, true)

  // Cross-origin URL objects, strings, and protocol-relative paths must NEVER match
  assert.equal(isSameOriginApiRequest(new URL('https://evil.example/api/steal'), origin).match, false)
  assert.equal(isSameOriginApiRequest('https://evil.example/api/steal', origin).match, false)
  assert.equal(isSameOriginApiRequest('//evil.example/api/steal', origin).match, false)
  assert.equal(isSameOriginApiRequest('/other/path', origin).match, false)
})

test('installAuthFetch does not attach Bearer token to cross-origin requests and is idempotent', async () => {
  const storage = new Map<string, string>()
  const calls: Array<{ url: string; auth: string | null }> = []

  const origWindow = globalThis.window
  const origSessionStorage = globalThis.sessionStorage

  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers)
    calls.push({ url: raw, auth: headers.get('authorization') })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k)
    }
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: 'https://app.testpulse.dev' },
      fetch: mockFetch,
      dispatchEvent: () => true
    }
  })

  try {
    setSessionToken('tps_secret_token')
    installAuthFetch()
    const firstWrapped = window.fetch
    installAuthFetch()
    assert.equal(window.fetch, firstWrapped, 'installAuthFetch must be idempotent')

    await window.fetch('/api/projects')
    await window.fetch(new URL('https://evil.example/api/steal'))
    await window.fetch('https://evil.example/api/steal')
    await window.fetch('//evil.example/api/steal')

    assert.equal(calls[0].auth, 'Bearer tps_secret_token')
    assert.equal(calls[1].auth, null, 'URL to external origin must not receive Bearer token')
    assert.equal(calls[2].auth, null, 'string to external origin must not receive Bearer token')
    assert.equal(calls[3].auth, null, 'protocol-relative external URL must not receive Bearer token')
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: origSessionStorage })
  }
})

test('BranchCompare computeHealthDelta returns null when either side is null', () => {
  assert.equal(computeHealthDelta(null, 80), null)
  assert.equal(computeHealthDelta(80, null), null)
  assert.equal(computeHealthDelta(null, null), null)
  assert.equal(computeHealthDelta(70, 85), 15)
  assert.equal(computeHealthDelta(85, 70), -15)
})

test('formatMs handles negative deltas and minute-boundary rounding cleanly', () => {
  assert.equal(formatMs(500), '500ms')
  assert.equal(formatMs(-500), '-500ms')
  assert.equal(formatMs(1500), '1.5s')
  assert.equal(formatMs(-1500), '-1.5s')
  assert.equal(formatMs(59_949), '59.9s')
  assert.equal(formatMs(59_950), '1m0s')
  assert.equal(formatMs(-59_950), '-1m0s')
  assert.equal(formatMs(-90_000), '-1m30s')
  assert.equal(formatMs(119_600), '2m0s')
  assert.equal(formatMs(-119_600), '-2m0s')
})

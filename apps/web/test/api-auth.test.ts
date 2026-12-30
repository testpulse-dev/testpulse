import test from 'node:test'
import assert from 'node:assert/strict'
import { apiFetch, fetchProjects, fetchRuns, removeIgnore, updateProject } from '../src/api.js'
import { checkSession } from '../src/auth.js'

test('apiFetch surfaces server error messages, forwards AbortSignal, and handles 204/empty responses', async () => {
  const origFetch = globalThis.fetch
  const controller = new AbortController()
  let receivedSignal: AbortSignal | null | undefined

  try {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      receivedSignal = init?.signal
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch
    const parsed = await apiFetch<{ ok: boolean }>('/api/health', { signal: controller.signal })
    assert.deepEqual(parsed, { ok: true })
    assert.equal(receivedSignal, controller.signal)

    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch
    assert.equal(await apiFetch<void>('/api/noop'), undefined)

    globalThis.fetch = (async () => new Response('', { status: 200 })) as typeof fetch
    assert.equal(await apiFetch<void>('/api/empty'), undefined)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Upstream exploded' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      })) as typeof fetch
    await assert.rejects(() => apiFetch('/api/fail'), /Upstream exploded/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('api fetches surface server JSON error messages instead of generic API status', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: 'Database temporarily unavailable' }), {
      status: 500,
      headers: { 'content-type': 'application/json' }
    })) as typeof fetch

  try {
    await assert.rejects(() => fetchRuns('acme'), /Database temporarily unavailable/)
    await assert.rejects(() => fetchProjects(), /Database temporarily unavailable/)
    await assert.rejects(() => removeIgnore('acme', 'fp-1'), /Database temporarily unavailable/)
    await assert.rejects(() => updateProject('acme', { name: 'Acme' }), /Database temporarily unavailable/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('api fetches forward AbortSignal to fetch', async () => {
  const origFetch = globalThis.fetch
  let receivedSignal: AbortSignal | null | undefined
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    receivedSignal = init?.signal
    return new Response(JSON.stringify({ projects: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch

  try {
    const controller = new AbortController()
    await fetchProjects(controller.signal)
    assert.equal(receivedSignal, controller.signal)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('removeIgnore and updateProject handle 204 and empty 200 responses cleanly', async () => {
  const origFetch = globalThis.fetch
  let mode: '204' | 'empty200' = '204'
  globalThis.fetch = (async () =>
    mode === '204'
      ? new Response(null, { status: 204 })
      : new Response('', { status: 200 })) as typeof fetch

  try {
    await removeIgnore('acme', 'fp-1')
    mode = 'empty200'
    await updateProject('acme', { name: 'Acme' })
  } finally {
    globalThis.fetch = origFetch
  }
})

test('checkSession distinguishes networkError from configured: false', async () => {
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch')
    }) as typeof fetch
    assert.deepEqual(await checkSession(), {
      configured: false,
      authenticated: false,
      networkError: true
    })

    globalThis.fetch = (async () => new Response('Bad Gateway', { status: 502 })) as typeof fetch
    assert.deepEqual(await checkSession(), {
      configured: false,
      authenticated: false,
      networkError: true
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ configured: false, authenticated: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })) as typeof fetch
    assert.deepEqual(await checkSession(), {
      configured: false,
      authenticated: false
    })
  } finally {
    globalThis.fetch = origFetch
  }
})

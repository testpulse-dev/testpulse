import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_DEMO_PROJECT_SLUG,
  canEnterDashboard,
  checkSession,
  initialViewForSession,
  isDemoReadOnly,
  resolveDemoProjectSlug,
  shouldShowAdminFeatures,
  type SessionState
} from '../src/auth.js'

test('demo read-only session helpers bypass LoginGate, select demo project, and hide Admin', () => {
  const unauthed: SessionState = { configured: true, authenticated: false }
  assert.equal(isDemoReadOnly(unauthed), false)
  assert.equal(canEnterDashboard(unauthed), false)
  assert.equal(initialViewForSession(unauthed), 'about')
  assert.equal(shouldShowAdminFeatures(unauthed), false)

  const authed: SessionState = { configured: true, authenticated: true }
  assert.equal(isDemoReadOnly(authed), false)
  assert.equal(canEnterDashboard(authed), true)
  assert.equal(initialViewForSession(authed), 'dashboard')
  assert.equal(shouldShowAdminFeatures(authed), true)

  const demoDefault: SessionState = { configured: false, authenticated: false, demoReadOnly: true }
  assert.equal(isDemoReadOnly(demoDefault), true)
  assert.equal(canEnterDashboard(demoDefault), true)
  assert.equal(resolveDemoProjectSlug(demoDefault), DEFAULT_DEMO_PROJECT_SLUG)
  assert.equal(initialViewForSession(demoDefault), 'dashboard')
  assert.equal(shouldShowAdminFeatures(demoDefault), false)

  const demoCustom: SessionState = {
    configured: true,
    authenticated: true,
    demoReadOnly: true,
    demoProjectSlug: '  custom-demo-slug  '
  }
  assert.equal(isDemoReadOnly(demoCustom), true)
  assert.equal(canEnterDashboard(demoCustom), true)
  assert.equal(resolveDemoProjectSlug(demoCustom), 'custom-demo-slug')
  assert.equal(initialViewForSession(demoCustom), 'dashboard')
  assert.equal(shouldShowAdminFeatures(demoCustom), false)
})

test('checkSession preserves demoReadOnly and demoProjectSlug from /api/admin/session', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        configured: false,
        authenticated: false,
        demoReadOnly: true,
        demoProjectSlug: 'demo-acme-bank'
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )) as typeof fetch

  try {
    const state = await checkSession()
    assert.deepEqual(state, {
      configured: false,
      authenticated: false,
      demoReadOnly: true,
      demoProjectSlug: 'demo-acme-bank'
    })
    assert.equal(canEnterDashboard(state), true)
    assert.equal(resolveDemoProjectSlug(state), 'demo-acme-bank')
    assert.equal(shouldShowAdminFeatures(state), false)
  } finally {
    globalThis.fetch = origFetch
  }
})

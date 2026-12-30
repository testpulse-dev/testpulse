import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { DEMO_ALLOWED_GET_ROUTES, registerAuthGate, requireAdmin, requireAuth, type GateDeps } from '../src/gate.js'

process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://unused:unused@127.0.0.1:1/unused'

async function buildGateTestApp(overrides: Partial<GateDeps> = {}) {
  const app = Fastify()
  await app.register(rateLimit, { max: 1000, timeWindow: '1 minute' })
  const deps: GateDeps = {
    insecureNoAuth: false,
    tokenSlug: async raw => (raw === 'tp_alpha' ? 'alpha' : null),
    runSlug: async id => (id === 'run-demo' ? 'demo-acme-bank' : id === 'run-other' ? 'other-proj' : null),
    demoReadOnly: true,
    ...overrides
  }
  registerAuthGate(app, deps)

  const ok = async (req: import('fastify').FastifyRequest) => ({ ok: true, auth: req.auth ?? null })
  const adminOk = async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    if (!requireAdmin(req, reply)) return
    return { ok: true }
  }
  const authOk = async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    await requireAuth(req, reply)
    if (reply.sent) return
    return { ok: true, auth: req.auth }
  }

  app.get('/health', ok)
  app.get('/api/admin/session', ok)
  app.post('/api/admin/login', ok)
  app.post('/api/admin/logout', ok)
  app.get('/api/admin/mfa/status', ok)
  app.post('/api/admin/mfa/setup', adminOk)
  app.post('/api/admin/mfa/enable', adminOk)
  app.post('/api/admin/mfa/disable', adminOk)
  app.get('/api/admin/projects', adminOk)
  app.post('/api/admin/projects', adminOk)
  app.delete('/api/admin/projects/:slug', adminOk)
  app.get('/api/admin/projects/:slug/tokens', adminOk)
  app.post('/api/admin/projects/:slug/tokens', adminOk)
  app.delete('/api/admin/tokens/:id', adminOk)

  for (const route of DEMO_ALLOWED_GET_ROUTES) {
    app.get(route, authOk)
  }

  app.post('/api/runs', authOk)
  app.patch('/api/projects/:slug', adminOk)
  app.put('/api/projects/:slug', adminOk)
  app.get('/api/projects/:slug/repo', adminOk)
  app.patch('/api/projects/:slug/repo', adminOk)
  app.post('/api/projects/:slug/scan', adminOk)
  app.post('/api/projects/:slug/codebase-scan', adminOk)
  app.post('/api/projects/:slug/digest/send', adminOk)
  app.post('/api/projects/:slug/docs', authOk)
  app.delete('/api/projects/:slug/docs/:docId', authOk)
  app.post('/api/projects/:slug/coverage-targets', authOk)
  app.post('/api/projects/:slug/ignores', authOk)
  app.delete('/api/projects/:slug/ignores/:fingerprint', authOk)
  app.post('/api/projects/:slug/gap-analyze', authOk)
  app.get('/api/future-unlisted-endpoint', ok)

  return app
}

function sendRaw(port: number, method: string, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end()
  })
}

test('DEMO_READ_ONLY allows safe dashboard GET and HEAD routes and sets demo auth context', async () => {
  const savedPw = process.env.ADMIN_PASSWORD
  delete process.env.ADMIN_PASSWORD
  const app = await buildGateTestApp({ demoReadOnly: true })
  try {
    const getUrls = [
      '/health',
      '/api/admin/session',
      '/api/projects',
      '/api/runs?project=demo-acme-bank',
      '/api/runs/run-demo',
      '/api/runs/run-demo/scenarios',
      '/api/runs/run-demo/regressions',
      '/api/runs/run-demo/timing-changes',
      '/api/projects/demo-acme-bank/health',
      '/api/projects/demo-acme-bank/health-trend',
      '/api/projects/demo-acme-bank/flaky',
      '/api/projects/demo-acme-bank/slowest',
      '/api/projects/demo-acme-bank/coverage',
      '/api/projects/demo-acme-bank/coverage-history',
      '/api/projects/demo-acme-bank/coverage-trend',
      '/api/projects/demo-acme-bank/branches',
      '/api/projects/demo-acme-bank/branch-comparison?base=main&compare=feat',
      '/api/projects/demo-acme-bank/digest',
      '/api/projects/demo-acme-bank/ignores',
      '/api/projects/demo-acme-bank/docs',
      '/api/projects/demo-acme-bank/gap-suggestions'
    ]
    for (const url of getUrls) {
      const getRes = await app.inject({ method: 'GET', url })
      assert.equal(getRes.statusCode, 200, `GET ${url} should return 200 even without ADMIN_PASSWORD`)
      if (url.startsWith('/api/') && url !== '/api/admin/session') {
        assert.deepEqual(getRes.json().auth, { kind: 'demo', slug: 'demo-acme-bank' })
      }
      const headRes = await app.inject({ method: 'HEAD', url })
      assert.equal(headRes.statusCode, 200, `HEAD ${url} should return 200`)
    }
  } finally {
    await app.close()
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
  }
})

test('DEMO_READ_ONLY hard-blocks all mutating methods, admin routes, repo/scan/digest routes, and unlisted GETs with 403', async () => {
  const app = await buildGateTestApp({ demoReadOnly: true, insecureNoAuth: true })
  try {
    const blocked: Array<[string, string, unknown?]> = [
      ['POST', '/api/admin/login', { password: 'x' }],
      ['POST', '/api/admin/logout'],
      ['GET', '/api/admin/mfa/status'],
      ['POST', '/api/admin/mfa/setup'],
      ['POST', '/api/admin/mfa/enable', { code: '123456' }],
      ['POST', '/api/admin/mfa/disable', { code: '123456' }],
      ['GET', '/api/admin/projects'],
      ['POST', '/api/admin/projects', { slug: 'x', name: 'X' }],
      ['DELETE', '/api/admin/projects/demo-acme-bank'],
      ['GET', '/api/admin/projects/demo-acme-bank/tokens'],
      ['POST', '/api/admin/projects/demo-acme-bank/tokens', { name: 't' }],
      ['DELETE', '/api/admin/tokens/00000000-0000-0000-0000-000000000000'],
      ['POST', '/api/runs', { projectSlug: 'demo-acme-bank' }],
      ['PATCH', '/api/projects/demo-acme-bank', { name: 'hacked' }],
      ['PUT', '/api/projects/demo-acme-bank', { name: 'hacked' }],
      ['GET', '/api/projects/demo-acme-bank/repo'],
      ['PATCH', '/api/projects/demo-acme-bank/repo', { repoUrl: 'https://evil.example/r.git' }],
      ['POST', '/api/projects/demo-acme-bank/scan', {}],
      ['POST', '/api/projects/demo-acme-bank/codebase-scan', { codebaseSummary: 'x' }],
      ['POST', '/api/projects/demo-acme-bank/digest/send', { days: 7 }],
      ['POST', '/api/projects/demo-acme-bank/docs', {}],
      ['DELETE', '/api/projects/demo-acme-bank/docs/00000000-0000-0000-0000-000000000000'],
      ['POST', '/api/projects/demo-acme-bank/coverage-targets', {}],
      ['POST', '/api/projects/demo-acme-bank/ignores', { fingerprint: 'abcdef' }],
      ['DELETE', '/api/projects/demo-acme-bank/ignores/abcdef'],
      ['POST', '/api/projects/demo-acme-bank/gap-analyze', {}],
      ['GET', '/api/future-unlisted-endpoint'],
      ['HEAD', '/api/future-unlisted-endpoint']
    ]

    for (const [method, url, payload] of blocked) {
      const res = await app.inject({
        method: method as 'GET',
        url,
        payload: payload as object | undefined
      })
      assert.equal(res.statusCode, 403, `${method} ${url} must return 403 even with insecureNoAuth=true`)
    }
  } finally {
    await app.close()
  }
})

test('DEMO_READ_ONLY holds under percent-encoding on real HTTP sockets', async () => {
  const app = await buildGateTestApp({ demoReadOnly: true, demoProjectSlug: 'demo-acme-bank' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const port = (app.server.address() as AddressInfo).port
  try {
    assert.equal(await sendRaw(port, 'GET', '/%61pi/projects'), 200)
    assert.equal(await sendRaw(port, 'GET', '/%61pi/projects/demo-acme-bank/%68ealth'), 200)
    assert.equal(await sendRaw(port, 'GET', '/%61pi/projects/other-proj/%68ealth'), 403)
    assert.equal(await sendRaw(port, 'GET', '/%61pi/projects/demo-acme-bank/%72epo'), 403)
    assert.equal(await sendRaw(port, 'POST', '/%61pi/projects/demo-acme-bank/%73can'), 403)
    assert.equal(await sendRaw(port, 'POST', '/%61pi/projects/demo-acme-bank/codebase-sc%61n'), 403)
    assert.equal(await sendRaw(port, 'POST', '/%61pi/projects/demo-acme-bank/digest/%73end'), 403)
    assert.equal(await sendRaw(port, 'GET', '/%61pi/admin/projects'), 403)
  } finally {
    await app.close()
  }
})

test('demoProjectSlug scopes project and run routes while exempting session and /api/projects', async () => {
  const app = await buildGateTestApp({ demoReadOnly: true, demoProjectSlug: 'demo-acme-bank' })
  try {
    // Exempt routes
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/session' })).statusCode, 200)
    const projectsRes = await app.inject({ method: 'GET', url: '/api/projects' })
    assert.equal(projectsRes.statusCode, 200)
    assert.deepEqual(projectsRes.json().auth, { kind: 'demo', slug: 'demo-acme-bank' })

    // Allowed scoped routes
    assert.equal((await app.inject({ method: 'GET', url: '/api/projects/demo-acme-bank/health' })).statusCode, 200)
    assert.equal((await app.inject({ method: 'GET', url: '/api/runs?project=demo-acme-bank' })).statusCode, 200)
    assert.equal((await app.inject({ method: 'GET', url: '/api/runs/run-demo' })).statusCode, 200)
    assert.equal((await app.inject({ method: 'GET', url: '/api/runs/run-demo/scenarios' })).statusCode, 200)

    // Denied other slugs and unscoped /api/runs
    assert.equal((await app.inject({ method: 'GET', url: '/api/projects/other-proj/health' })).statusCode, 403)
    assert.equal((await app.inject({ method: 'GET', url: '/api/runs?project=other-proj' })).statusCode, 403)
    assert.equal((await app.inject({ method: 'GET', url: '/api/runs' })).statusCode, 403)
    assert.equal((await app.inject({ method: 'GET', url: '/api/runs/run-other' })).statusCode, 403)
    assert.equal((await app.inject({ method: 'GET', url: '/api/runs/run-other/regressions' })).statusCode, 403)
    assert.equal((await app.inject({ method: 'GET', url: '/api/runs/unknown-run/timing-changes' })).statusCode, 403)
  } finally {
    await app.close()
  }
})

test('buildApp: GET /api/admin/session and demo gate respond dynamically to DEMO_READ_ONLY env var', async () => {
  const savedDemo = process.env.DEMO_READ_ONLY
  const savedSlug = process.env.DEMO_PROJECT_SLUG
  const savedPw = process.env.ADMIN_PASSWORD
  const { buildApp } = await import('../src/app.js')
  const app = await buildApp({ logger: false })

  try {
    // 1. Default (disabled): exact keys only, no demoReadOnly / demoProjectSlug properties
    delete process.env.DEMO_READ_ONLY
    delete process.env.DEMO_PROJECT_SLUG
    process.env.ADMIN_PASSWORD = 'secret'
    const offRes = await app.inject({ method: 'GET', url: '/api/admin/session' })
    assert.equal(offRes.statusCode, 200)
    assert.equal(offRes.headers['cache-control'], 'no-store')
    assert.deepEqual(offRes.json(), { configured: true, authenticated: false })
    assert.equal('demoReadOnly' in offRes.json(), false)
    assert.equal('demoProjectSlug' in offRes.json(), false)

    // 2. Enabled dynamically without ADMIN_PASSWORD
    process.env.DEMO_READ_ONLY = 'true'
    process.env.DEMO_PROJECT_SLUG = 'demo-acme-bank'
    delete process.env.ADMIN_PASSWORD

    const onRes = await app.inject({ method: 'GET', url: '/api/admin/session' })
    assert.equal(onRes.statusCode, 200)
    assert.equal(onRes.headers['cache-control'], 'no-store')
    assert.deepEqual(onRes.json(), {
      configured: false,
      authenticated: false,
      demoReadOnly: true,
      demoProjectSlug: 'demo-acme-bank'
    })

    // Real app blocks mutating / sensitive / unscoped routes with 403
    for (const [method, url, payload] of [
      ['POST', '/api/admin/login', { password: 'secret' }],
      ['POST', '/api/runs', { projectSlug: 'demo-acme-bank' }],
      ['GET', '/api/admin/projects'],
      ['GET', '/api/admin/mfa/status'],
      ['GET', '/api/projects/demo-acme-bank/repo'],
      ['PATCH', '/api/projects/demo-acme-bank/repo', {}],
      ['POST', '/api/projects/demo-acme-bank/scan', {}],
      ['POST', '/api/projects/demo-acme-bank/codebase-scan', {}],
      ['POST', '/api/projects/demo-acme-bank/digest/send', {}],
      ['GET', '/api/projects/other-slug/health'],
      ['GET', '/api/runs?project=other-slug']
    ] as const) {
      const r = await app.inject({ method: method as 'GET', url, payload: payload as object | undefined })
      assert.equal(r.statusCode, 403, `${method} ${url} must return 403 in real buildApp demo mode`)
    }
  } finally {
    await app.close()
    if (savedDemo === undefined) delete process.env.DEMO_READ_ONLY
    else process.env.DEMO_READ_ONLY = savedDemo
    if (savedSlug === undefined) delete process.env.DEMO_PROJECT_SLUG
    else process.env.DEMO_PROJECT_SLUG = savedSlug
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
  }
})

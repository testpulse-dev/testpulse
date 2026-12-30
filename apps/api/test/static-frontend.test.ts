import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DASHBOARD_CSP, resolveStaticDir } from '../src/static.js'

process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://unused:unused@127.0.0.1:1/unused'

function makeFixtureStaticDir() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'testpulse-static-'))
  const webDist = path.join(base, 'dist')
  const outsideSecret = path.join(base, 'secret.txt')
  mkdirSync(path.join(webDist, 'assets'), { recursive: true })
  writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_ROOT')
  writeFileSync(
    path.join(webDist, 'index.html'),
    '<!doctype html><html><head><title>Testpulse</title><script type="module" src="/assets/app-abc123.js"></script></head><body><div id="root"></div></body></html>'
  )
  writeFileSync(path.join(webDist, 'assets', 'app-abc123.js'), 'console.log("testpulse")')
  writeFileSync(path.join(webDist, 'assets', 'app-abc123.css'), 'body{margin:0}')
  writeFileSync(path.join(webDist, '.env'), 'ADMIN_PASSWORD=leaked')
  symlinkSync(outsideSecret, path.join(webDist, 'assets', 'escape.js'))
  return { base, webDist }
}

function sendRaw(
  port: number,
  method: string,
  target: string
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

test('resolveStaticDir honors explicit opt-out and STATIC_DIR env var', () => {
  const { base, webDist } = makeFixtureStaticDir()
  const saved = process.env.STATIC_DIR
  try {
    assert.equal(resolveStaticDir(false), null)
    assert.equal(resolveStaticDir(webDist), realpathSync(webDist))

    process.env.STATIC_DIR = 'false'
    assert.equal(resolveStaticDir(), null)

    process.env.STATIC_DIR = webDist
    assert.equal(resolveStaticDir(), realpathSync(webDist))

    process.env.STATIC_DIR = path.join(base, 'does-not-exist')
    assert.equal(resolveStaticDir(), null)
  } finally {
    if (saved === undefined) delete process.env.STATIC_DIR
    else process.env.STATIC_DIR = saved
    rmSync(base, { recursive: true, force: true })
  }
})

test('static frontend serves index.html, hashed assets, and SPA routes without weakening /api/* CSP or auth gate', async () => {
  const { base, webDist } = makeFixtureStaticDir()
  const savedDemo = process.env.DEMO_READ_ONLY
  const savedSlug = process.env.DEMO_PROJECT_SLUG
  const savedPw = process.env.ADMIN_PASSWORD
  process.env.DEMO_READ_ONLY = 'true'
  process.env.DEMO_PROJECT_SLUG = 'demo-acme-bank'
  delete process.env.ADMIN_PASSWORD

  const { buildApp } = await import('../src/app.js')
  const app = await buildApp({ logger: false, staticDir: webDist })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const port = (app.server.address() as AddressInfo).port

  try {
    // 1. Root serves Dashboard HTML with dashboard CSP and no-cache
    const root = await sendRaw(port, 'GET', '/')
    assert.equal(root.status, 200)
    assert.match(String(root.headers['content-type']), /^text\/html/)
    assert.equal(root.headers['cache-control'], 'no-cache')
    assert.equal(root.headers['content-security-policy'], DASHBOARD_CSP)
    assert.ok(root.body.includes('<div id="root"></div>'))

    // HEAD / returns 200 with headers and empty body
    const headRoot = await sendRaw(port, 'HEAD', '/')
    assert.equal(headRoot.status, 200)
    assert.equal(headRoot.body, '')
    assert.ok(Number(headRoot.headers['content-length']) > 0)

    // 2. Hashed Vite assets get immutable caching and proper MIME types
    const js = await sendRaw(port, 'GET', '/assets/app-abc123.js')
    assert.equal(js.status, 200)
    assert.match(String(js.headers['content-type']), /^application\/javascript/)
    assert.equal(js.headers['cache-control'], 'public, max-age=31536000, immutable')
    assert.equal(js.body, 'console.log("testpulse")')

    const css = await sendRaw(port, 'GET', '/assets/app-abc123.css')
    assert.equal(css.status, 200)
    assert.match(String(css.headers['content-type']), /^text\/css/)

    // 3. Clean client-side SPA routes fall back to index.html
    const spa = await sendRaw(port, 'GET', '/dashboard')
    assert.equal(spa.status, 200)
    assert.match(String(spa.headers['content-type']), /^text\/html/)
    assert.ok(spa.body.includes('<div id="root"></div>'))

    // 4. Missing assets, dotfiles, traversal, and symlink escapes are blocked (404, never index.html)
    for (const badPath of [
      '/assets/missing.js',
      '/favicon.ico',
      '/.env',
      '/assets/escape.js',
      '/..%2fsecret.txt',
      '/%2e%2e/secret.txt',
      '/foo/../secret.txt'
    ]) {
      const r = await sendRaw(port, 'GET', badPath)
      assert.equal(r.status, 404, `GET ${badPath} must return 404`)
      assert.ok(!r.body.includes('TOP_SECRET_OUTSIDE_ROOT'), `GET ${badPath} must not leak outside files`)
      assert.ok(!r.body.includes('ADMIN_PASSWORD=leaked'), `GET ${badPath} must not leak dotfiles`)
      assert.ok(!r.body.includes('<div id="root"></div>'), `GET ${badPath} must not fall back to index.html`)
    }

    // 5. /api/* NEVER gets SPA fallback (even unknown, percent-encoded, or double-slash spellings) and keeps strict API CSP
    for (const apiMissing of ['/api', '/api/does-not-exist', '/%61pi/does-not-exist', '//api/does-not-exist']) {
      const r = await sendRaw(port, 'GET', apiMissing)
      assert.equal(r.status, 404, `GET ${apiMissing} must return 404 JSON, not SPA fallback`)
      assert.match(String(r.headers['content-type']), /^application\/json/)
      assert.ok(String(r.headers['content-security-policy']).includes("default-src 'none'"), `strict CSP on ${apiMissing}`)
    }

    // 6. Real /api/admin/session keeps strict API CSP and demo metadata
    const session = await sendRaw(port, 'GET', '/api/admin/session')
    assert.equal(session.status, 200)
    assert.ok(String(session.headers['content-security-policy']).includes("default-src 'none'"))
    assert.deepEqual(JSON.parse(session.body), {
      configured: false,
      authenticated: false,
      demoReadOnly: true,
      demoProjectSlug: 'demo-acme-bank'
    })

    // 7. DEMO_READ_ONLY gate still hard-blocks writes & admin routes (including unmatched DELETE /api/projects/:slug)
    for (const [method, target] of [
      ['POST', '/api/runs'],
      ['DELETE', '/api/projects/demo-acme-bank'],
      ['DELETE', '/api/admin/projects/demo-acme-bank'],
      ['PATCH', '/api/projects/demo-acme-bank'],
      ['GET', '/api/admin/projects'],
      ['GET', '/%61pi/admin/projects'],
      ['POST', '/']
    ]) {
      const r = await sendRaw(port, method, target)
      assert.equal(r.status, 403, `${method} ${target} must return 403 in DEMO_READ_ONLY mode`)
    }

    // 8. /health remains open with strict API CSP
    const health = await sendRaw(port, 'GET', '/health')
    assert.equal(health.status, 200)
    assert.deepEqual(JSON.parse(health.body), { status: 'ok' })
    assert.ok(String(health.headers['content-security-policy']).includes("default-src 'none'"))
  } finally {
    await app.close()
    rmSync(base, { recursive: true, force: true })
    if (savedDemo === undefined) delete process.env.DEMO_READ_ONLY
    else process.env.DEMO_READ_ONLY = savedDemo
    if (savedSlug === undefined) delete process.env.DEMO_PROJECT_SLUG
    else process.env.DEMO_PROJECT_SLUG = savedSlug
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
  }
})

test('static frontend in standard auth mode serves UI while /api/* remains strictly gated (401)', async () => {
  const { base, webDist } = makeFixtureStaticDir()
  const savedDemo = process.env.DEMO_READ_ONLY
  const savedPw = process.env.ADMIN_PASSWORD
  delete process.env.DEMO_READ_ONLY
  process.env.ADMIN_PASSWORD = 'super-secret-admin-password'

  const { buildApp } = await import('../src/app.js')
  const app = await buildApp({ logger: false, staticDir: webDist })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const port = (app.server.address() as AddressInfo).port

  try {
    const root = await sendRaw(port, 'GET', '/')
    assert.equal(root.status, 200)
    assert.ok(root.body.includes('<div id="root"></div>'))

    assert.equal((await sendRaw(port, 'GET', '/api/projects')).status, 401)
    assert.equal((await sendRaw(port, 'GET', '/%61pi/projects')).status, 401)
    assert.equal((await sendRaw(port, 'GET', '/api/admin/projects')).status, 401)
    assert.equal((await sendRaw(port, 'POST', '/api/runs')).status, 401)
    assert.equal((await sendRaw(port, 'GET', '/api/unknown')).status, 404)
  } finally {
    await app.close()
    rmSync(base, { recursive: true, force: true })
    if (savedDemo === undefined) delete process.env.DEMO_READ_ONLY
    else process.env.DEMO_READ_ONLY = savedDemo
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
  }
})

test('static SPA routes served via setNotFoundHandler are rate limited (429) and cache index.html', async () => {
  const { base, webDist } = makeFixtureStaticDir()
  const savedDemo = process.env.DEMO_READ_ONLY
  const savedPw = process.env.ADMIN_PASSWORD
  process.env.DEMO_READ_ONLY = 'true'
  delete process.env.ADMIN_PASSWORD

  const { buildApp } = await import('../src/app.js')
  const app = await buildApp({ logger: false, staticDir: webDist })

  try {
    // Delete index.html after registration to verify SPA fallback serves the cached copy.
    rmSync(path.join(webDist, 'index.html'))

    let okCount = 0
    let limitedCount = 0
    for (let i = 0; i < 210; i++) {
      const res = await app.inject({ method: 'GET', url: '/dashboard', remoteAddress: '198.51.100.42' })
      if (res.statusCode === 200) {
        okCount++
        assert.ok(res.body.includes('<div id="root"></div>'))
      } else if (res.statusCode === 429) {
        limitedCount++
      } else {
        assert.fail(`unexpected status ${res.statusCode} on SPA route`)
      }
    }
    assert.equal(okCount, 200)
    assert.equal(limitedCount, 10)
  } finally {
    await app.close()
    rmSync(base, { recursive: true, force: true })
    if (savedDemo === undefined) delete process.env.DEMO_READ_ONLY
    else process.env.DEMO_READ_ONLY = savedDemo
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { trustedProxyHops } from '../src/proxy.js'

process.env.DATABASE_URL = 'postgres://unused:unused@127.0.0.1:1/unused'

test('TRUST_PROXY parses to a hop count and rejects anything else', () => {
  assert.equal(trustedProxyHops(undefined), false)
  assert.equal(trustedProxyHops('false'), false)
  assert.equal(trustedProxyHops('true'), 1)
  assert.equal(trustedProxyHops('2'), 2)
  assert.throws(() => trustedProxyHops('yes'))
})

async function limitedRequests(
  url: string,
  forwardedFor: (i: number) => string,
  trust: string,
  remoteAddress: string
): Promise<number> {
  process.env.TRUST_PROXY = trust
  const { buildApp } = await import('../src/app.js')
  const app = await buildApp({ logger: false })
  let limited = 0
  for (let i = 0; i < 210; i++) {
    const res = await app.inject({ method: 'GET', url, remoteAddress, headers: { 'x-forwarded-for': forwardedFor(i) } })
    if (res.statusCode === 429) limited++
  }
  await app.close()
  delete process.env.TRUST_PROXY
  return limited
}

test('/health is exempt from global rate limiting', async () => {
  assert.equal(await limitedRequests('/health', () => '203.0.113.9', 'false', '127.0.0.1'), 0)
})

test('behind a proxy, client-written X-Forwarded-For entries do not evade the rate limit', async () => {
  // the proxy appends the real client address on the right
  assert.equal(await limitedRequests('/api/admin/session', i => `10.0.${i}.1, 203.0.113.9`, 'true', '198.51.100.1'), 10)
  assert.equal(await limitedRequests('/api/admin/session', () => '127.0.0.1, 203.0.113.9', 'true', '198.51.100.1'), 10)
})

test('without a proxy the header is ignored, and localhost has no exemption', async () => {
  assert.equal(await limitedRequests('/api/admin/session', i => `10.0.${i}.1`, 'false', '127.0.0.1'), 10)
})

test('API-only mode (staticDir: false) rate-limits unmatched 404 routes', async () => {
  delete process.env.TRUST_PROXY
  const { buildApp } = await import('../src/app.js')
  const app = await buildApp({ logger: false, staticDir: false })
  try {
    let notFound = 0
    let limited = 0
    for (let i = 0; i < 210; i++) {
      const res = await app.inject({ method: 'GET', url: '/api/does-not-exist', remoteAddress: '198.51.100.77' })
      if (res.statusCode === 404) {
        notFound++
        assert.deepEqual(res.json(), { error: 'Not found' })
        assert.equal(res.headers['cache-control'], 'no-store')
      } else if (res.statusCode === 429) {
        limited++
      } else {
        assert.fail(`unexpected status ${res.statusCode} on unmatched API-only route`)
      }
    }
    assert.equal(notFound, 200)
    assert.equal(limited, 10)
  } finally {
    await app.close()
  }
})

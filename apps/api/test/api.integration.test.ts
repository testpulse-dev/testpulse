// Integration tests: real Fastify app (buildApp) against a real Postgres.
// Needs TEST_DATABASE_URL pointing at a throwaway database; skipped when it is not set.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import path from 'path'
import { fileURLToPath } from 'url'

const url = process.env.TEST_DATABASE_URL
const skip = url ? false : 'TEST_DATABASE_URL is not set'

process.env.DATABASE_URL = url ?? 'postgres://unused:unused@127.0.0.1:1/unused'
process.env.ADMIN_PASSWORD = 'integration-test-password-123'
process.env.ENCRYPTION_KEY = '0'.repeat(63) + '1'
process.env.NODE_ENV = 'test'

const PASSWORD = process.env.ADMIN_PASSWORD
const run = `it${Date.now().toString(36)}`
const slugA = `${run}-a`
const slugB = `${run}-b`

type App = Awaited<ReturnType<typeof import('../src/app.js').buildApp>>
let app: App
let adminToken = ''
let tokenA = ''
let tokenB = ''
let closeDb: () => Promise<void> = async () => {}

const json = { 'content-type': 'application/json' }
const bearer = (t: string) => ({ authorization: `Bearer ${t}` })
async function call(method: string, urlPath: string, opts: { token?: string; body?: unknown; ip?: string } = {}) {
  const res = await app.inject({
    method: method as 'GET',
    url: urlPath,
    headers: { ...(opts.body !== undefined ? json : {}), ...(opts.token ? bearer(opts.token) : {}) },
    payload: opts.body as object | undefined,
    remoteAddress: opts.ip
  })
  let body: any = null
  try { body = res.json() } catch { /* not json */ }
  return { status: res.statusCode, body, headers: res.headers }
}

before(async () => {
  if (skip) return
  const { migrate } = await import('drizzle-orm/node-postgres/migrator')
  const { db, pool } = await import('../src/db/index.js')
  await migrate(db, { migrationsFolder: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'drizzle') })
  const { adminSettings } = await import('../src/db/schema.js')
  await db.delete(adminSettings) // start without MFA
  const { buildApp } = await import('../src/app.js')
  app = await buildApp({ logger: false })
  await app.ready()
  closeDb = async () => { await pool.end() }
})

after(async () => {
  if (skip) return
  const { db } = await import('../src/db/index.js')
  const { projects, adminSettings } = await import('../src/db/schema.js')
  const { inArray } = await import('drizzle-orm')
  await db.delete(projects).where(inArray(projects.slug, [slugA, slugB]))
  await db.delete(adminSettings)
  await app.close()
  await closeDb()
})

test('anonymous requests are rejected and /health stays open', { skip }, async () => {
  assert.equal((await call('GET', '/health')).status, 200)
  assert.equal((await call('GET', '/api/projects')).status, 401)
  assert.equal((await call('GET', `/api/projects/${slugA}/docs`)).status, 401)
  assert.equal((await call('POST', '/api/runs', { body: {} })).status, 401)
  const legacy = await app.inject({ method: 'GET', url: '/api/admin/projects', headers: { 'x-admin-password': PASSWORD } })
  assert.equal(legacy.statusCode, 401, 'the old password header must grant nothing')
})

test('login: wrong password fails, correct password returns a working session', { skip }, async () => {
  const bad = await call('POST', '/api/admin/login', { body: { password: 'nope' } })
  assert.equal(bad.status, 403)
  assert.equal(bad.body.error, 'Invalid credentials')
  const ok = await call('POST', '/api/admin/login', { body: { password: PASSWORD } })
  assert.equal(ok.status, 200)
  assert.match(ok.body.token, /^tps_[0-9a-f]{64}$/)
  adminToken = ok.body.token
  const session = await call('GET', '/api/admin/session', { token: adminToken })
  assert.deepEqual(session.body, { configured: true, authenticated: true })
  assert.equal((await call('GET', '/api/admin/projects', { token: adminToken })).status, 200)
  assert.equal((await call('POST', '/api/admin/logout', { token: 'tps_' + 'a'.repeat(64) })).status, 401, 'a made-up session cannot even log out')
  const second = (await call('POST', '/api/admin/login', { body: { password: PASSWORD } })).body.token
  assert.equal((await call('GET', '/api/admin/projects', { token: second })).status, 200)
  assert.equal((await call('POST', '/api/admin/logout', { token: second })).status, 200)
  assert.equal((await call('GET', '/api/admin/projects', { token: second })).status, 401, 'logout must invalidate the session')
})

test('admin creates projects; project tokens are scoped to their own project', { skip }, async () => {
  const a = await call('POST', '/api/admin/projects', { token: adminToken, body: { slug: slugA, name: 'A' } })
  const b = await call('POST', '/api/admin/projects', { token: adminToken, body: { slug: slugB, name: 'B' } })
  assert.equal(a.status, 201); assert.equal(b.status, 201)
  tokenA = a.body.token; tokenB = b.body.token
  assert.match(tokenA, new RegExp(`^tp_${slugA}_[0-9a-f]{48}$`))
  assert.equal((await call('POST', '/api/admin/projects', { token: adminToken, body: { slug: slugA, name: 'dup' } })).status, 409)

  const payload = { projectSlug: slugA, score: 80, filesScanned: 2, issues: [{ file: 'a.spec.ts', line: 3, rule: 'no-assertion', severity: 'critical', message: 'm' }] }
  const pushed = await call('POST', '/api/runs', { token: tokenA, body: payload })
  assert.equal(pushed.status, 201)
  assert.equal((await call('POST', '/api/runs', { token: tokenA, body: { ...payload, projectSlug: slugB } })).status, 403, 'token A pushing into B')
  assert.equal((await call('POST', '/api/runs', { token: tokenB, body: payload })).status, 403, 'token B pushing into A')

  const runs = await call('GET', `/api/runs?project=${slugA}`, { token: tokenA })
  assert.equal(runs.status, 200); assert.equal(runs.body.runs.length, 1)
  assert.equal((await call('GET', `/api/runs?project=${slugA}`, { token: tokenB })).status, 403)
  const runId = pushed.body.runId
  assert.equal((await call('GET', `/api/runs/${runId}`, { token: tokenA })).status, 200)
  assert.equal((await call('GET', `/api/runs/${runId}`, { token: tokenB })).status, 403, 'reading another project run by id')
  assert.equal((await call('GET', `/api/projects/${slugA}/docs`, { token: tokenA })).status, 200)
  assert.equal((await call('GET', `/api/projects/${slugA}/docs`, { token: tokenB })).status, 403)

  const summary = await call('GET', '/api/projects', { token: adminToken })
  assert.equal(summary.status, 200)
  assert.ok(Array.isArray(summary.body?.projects))
  const projA = summary.body.projects.find((p: { slug: string }) => p.slug === slugA)
  assert.ok(projA, `expected ${slugA} in GET /api/projects summary`)
  assert.equal(projA.runCount, 1)
  assert.equal(projA.latestScore, 80)
  assert.ok(projA.lastRunAt, 'expected lastRunAt to be populated')
})

test('project tokens cannot reach admin-only endpoints', { skip }, async () => {
  for (const [m, u, b] of [
    ['GET', '/api/projects', undefined],
    ['GET', '/api/admin/projects', undefined],
    ['PATCH', `/api/projects/${slugA}`, { name: 'x' }],
    ['PATCH', `/api/projects/${slugA}/repo`, { repoBranch: 'main' }],
    ['POST', `/api/projects/${slugA}/scan`, {}],
    ['POST', `/api/projects/${slugA}/digest/send`, {}]
  ] as const) assert.equal((await call(m, u, { token: tokenA, body: b })).status, 403, `${m} ${u}`)
})

test('project tokens cannot delete docs or mutate ignores; admin session can delete docs', { skip }, async () => {
  const doc = { filename: 'b-only.md', contentText: 'x', chunks: [{ index: 0, heading: null, text: 'x' }], charCount: 1 }
  const made = await call('POST', `/api/projects/${slugB}/docs`, { token: tokenB, body: doc })
  assert.equal(made.status, 201)
  assert.equal((await call('DELETE', `/api/projects/${slugA}/docs/${made.body.id}`, { token: tokenA })).status, 403)
  assert.equal((await call('DELETE', `/api/projects/${slugB}/docs/${made.body.id}`, { token: tokenB })).status, 403)
  assert.equal((await call('POST', `/api/projects/${slugA}/ignores`, { token: tokenA, body: { fingerprint: 'abcdef123456' } })).status, 403)
  assert.equal((await call('POST', `/api/projects/${slugB}/ignores`, { token: tokenB, body: { fingerprint: 'abcdef123456' } })).status, 403)
  assert.equal((await call('GET', `/api/projects/${slugB}/docs`, { token: tokenB })).body.docs.length, 1)
  assert.equal((await call('DELETE', `/api/projects/${slugB}/docs/not-a-uuid`, { token: adminToken })).status, 404)
  assert.equal((await call('DELETE', `/api/projects/${slugA}/docs/${made.body.id}`, { token: adminToken })).status, 404)
  assert.equal((await call('DELETE', `/api/projects/${slugB}/docs/${made.body.id}`, { token: adminToken })).status, 200)
})

test('MFA codes cannot be guessed without limit, even with a session', { skip }, async () => {
  const { mfaLimiter } = await import('../src/limiter.js')
  mfaLimiter.reset()
  try {
    const guess = () => call('POST', '/api/admin/mfa/enable', { token: adminToken, body: { code: '000000' }, ip: '203.0.113.8' })
    await call('POST', '/api/admin/mfa/setup', { token: adminToken, body: { password: PASSWORD } })
    for (let i = 0; i < 5; i++) assert.equal((await guess()).status, 403)
    assert.equal((await guess()).status, 429)
    assert.equal((await call('POST', '/api/admin/mfa/disable', { token: adminToken, body: { code: '000000' }, ip: '203.0.113.8' })).status, 429)
  } finally { mfaLimiter.reset() }
})

test('outbound and clone targets are validated server-side', { skip }, async () => {
  const hook = await call('PATCH', `/api/projects/${slugA}`, { token: adminToken, body: { slackWebhookUrl: 'https://evil.example.com/x' } })
  assert.equal(hook.status, 400)
  for (const repoUrl of ['file:///etc', 'http://93.184.216.34/r.git', 'https://169.254.169.254/r.git', 'https://u:p@93.184.216.34/r.git']) {
    assert.equal((await call('PATCH', `/api/projects/${slugA}/repo`, { token: adminToken, body: { repoUrl } })).status, 400, repoUrl)
  }
  assert.equal((await call('PATCH', `/api/projects/${slugA}/repo`, { token: adminToken, body: { repoBranch: '--upload-pack=x' } })).status, 400)
  assert.equal((await call('PATCH', `/api/projects/${slugA}/repo`, { token: adminToken, body: { testPath: '../../etc' } })).status, 400)
})

test('stored secrets are encrypted at rest', { skip }, async () => {
  const set = await call('PATCH', `/api/projects/${slugA}/repo`, { token: adminToken, body: { repoToken: 'ghp_plaintext_should_never_hit_the_db' } })
  assert.equal(set.status, 200)
  const { db } = await import('../src/db/index.js')
  const { projects } = await import('../src/db/schema.js')
  const { eq } = await import('drizzle-orm')
  const [row] = await db.select().from(projects).where(eq(projects.slug, slugA))
  assert.ok(row.repoToken && !row.repoToken.includes('ghp_plaintext'), 'repo token must not be stored in clear')
  assert.match(row.repoToken!, /^v1:[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/)
  for (const body of [{}, { name: 'A' }]) {
    const patched = await call('PATCH', `/api/projects/${slugA}`, { token: adminToken, body })
    assert.ok(!('repoToken' in patched.body.project), 'a project response must not carry stored secrets')
  }
  const shown = await call('GET', `/api/projects/${slugA}/repo`, { token: adminToken })
  assert.equal(shown.body.hasToken, true)
  assert.ok(!JSON.stringify(shown.body).includes('ghp_'))
})

test('MFA: setup, enable, login needs a code, codes are single-use, setup is refused while enabled', { skip }, async () => {
  const OTPAuth = await import('otpauth')
  const { mfaLimiter } = await import('../src/limiter.js')
  mfaLimiter.reset()
  const otherSession = (await call('POST', '/api/admin/login', { body: { password: PASSWORD } })).body.token
  const setup = await call('POST', '/api/admin/mfa/setup', { token: adminToken, body: { password: PASSWORD } })
  assert.equal(setup.status, 200)
  assert.equal(setup.headers['cache-control'], 'no-store')
  const totp = OTPAuth.URI.parse(setup.body.otpUri) as import('otpauth').TOTP
  const at = (steps: number) => totp.generate({ timestamp: Date.now() + steps * 30_000 })

  assert.equal((await call('POST', '/api/admin/mfa/enable', { token: adminToken, body: { code: 'bad' } })).status, 400)
  assert.equal((await call('POST', '/api/admin/mfa/enable', { token: adminToken, body: { code: '000000' } })).status, 403)
  assert.equal((await call('POST', '/api/admin/mfa/enable', { token: adminToken, body: { code: at(-1) } })).status, 200)
  assert.equal((await call('POST', '/api/admin/mfa/setup', { token: adminToken, body: { password: PASSWORD } })).status, 409, 'must not be able to reset MFA with a session alone')
  assert.equal((await call('GET', '/api/admin/projects', { token: otherSession })).status, 401, 'enabling MFA must revoke other sessions')

  const noCode = await call('POST', '/api/admin/login', { body: { password: PASSWORD } })
  assert.equal(noCode.status, 401); assert.equal(noCode.body.mfaRequired, true)
  // Code used for enable must not be accepted again at login
  assert.equal((await call('POST', '/api/admin/login', { body: { password: PASSWORD, code: at(-1) } })).status, 403, 'enable code cannot be replayed at login')

  const code = at(0)
  const ok = await call('POST', '/api/admin/login', { body: { password: PASSWORD, code } })
  assert.equal(ok.status, 200)
  assert.equal((await call('POST', '/api/admin/login', { body: { password: PASSWORD, code } })).status, 403, 'replayed code')

  assert.equal((await call('POST', '/api/admin/mfa/disable', { token: ok.body.token, body: {} })).status, 400)
  assert.equal((await call('POST', '/api/admin/mfa/disable', { token: ok.body.token, body: { code: at(1) } })).status, 200)
  adminToken = (await call('POST', '/api/admin/login', { body: { password: PASSWORD } })).body.token
  assert.ok(adminToken)

  // Verify admin_settings singleton holds a single row even after repeated setups
  const { db } = await import('../src/db/index.js')
  const { adminSettings } = await import('../src/db/schema.js')
  const rows = await db.select().from(adminSettings)
  assert.equal(rows.length, 1)
})

test('brute force: 5 failures lock the address, even for the right password', { skip }, async () => {
  const { loginLimiter } = await import('../src/limiter.js')
  loginLimiter.reset()
  try {
    for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/admin/login', { body: { password: `guess${i}` }, ip: '203.0.113.7' })).status, 403)
    const locked = await call('POST', '/api/admin/login', { body: { password: PASSWORD }, ip: '203.0.113.7' })
    assert.equal(locked.status, 429)
    assert.ok(Number(locked.headers['retry-after']) > 0)
  } finally { loginLimiter.reset() }
})

test('non-empty scenarioResults and endpoints exercise health, flaky, slowest, branches, coverage, and docs guards on Postgres', { skip }, async () => {
  // Upload OpenAPI coverage targets for slugB
  const targetsRes = await call('POST', `/api/projects/${slugB}/coverage-targets`, {
    token: tokenB,
    body: {
      source: 'openapi',
      targets: [
        { verb: 'GET', path: '/orders', domain: 'orders', summary: 'List orders' },
        { verb: 'POST', path: '/orders', domain: 'orders', summary: 'Create order' },
        { verb: 'DELETE', path: '/orders/:id', domain: 'orders', summary: 'Delete order' }
      ]
    }
  })
  assert.equal(targetsRes.status, 201)
  assert.equal(targetsRes.body.inserted, 3)

  // Ingest 3 runs across 2 branches with realistic scenarioResults (pass -> fail -> pass) and endpoints
  const run1 = await call('POST', '/api/runs', {
    token: tokenB,
    body: {
      projectSlug: slugB,
      branch: 'main',
      commitSha: 'aaaa111',
      score: 90,
      filesScanned: 2,
      issues: [],
      endpoints: [
        { verb: 'GET', path: '/api/v1/orders', scenarioName: 'lists orders' },
        { verb: 'POST', path: '/api/v1/orders', scenarioName: 'creates order' }
      ],
      scenarioResults: [
        { suite: 'orders', classname: 'OrdersSpec', name: 'lists orders', status: 'pass', durationMs: 120 },
        { suite: 'orders', classname: 'OrdersSpec', name: 'creates order', status: 'pass', durationMs: 350 }
      ]
    }
  })
  assert.equal(run1.status, 201)
  await new Promise(r => setTimeout(r, 5))

  const run2 = await call('POST', '/api/runs', {
    token: tokenB,
    body: {
      projectSlug: slugB,
      branch: 'main',
      commitSha: 'bbbb222',
      score: 85,
      filesScanned: 2,
      issues: [{ file: 'orders.spec.ts', line: 12, rule: 'karate-explicit-sleep', severity: 'warning', message: 'sleep', scenarioName: 'creates order' }],
      endpoints: [
        { verb: 'GET', path: '/api/v1/orders', scenarioName: 'lists orders' }
      ],
      scenarioResults: [
        { suite: 'orders', classname: 'OrdersSpec', name: 'lists orders', status: 'pass', durationMs: 180 },
        { suite: 'orders', classname: 'OrdersSpec', name: 'creates order', status: 'fail', durationMs: 900, failureMessage: 'timeout waiting for order' }
      ]
    }
  })
  assert.equal(run2.status, 201)
  await new Promise(r => setTimeout(r, 5))

  const run3 = await call('POST', '/api/runs', {
    token: tokenB,
    body: {
      projectSlug: slugB,
      branch: 'feat/payments',
      commitSha: 'cccc333',
      score: 92,
      filesScanned: 2,
      issues: [],
      endpoints: [
        { verb: 'GET', path: '/api/v1/orders', scenarioName: 'lists orders' },
        { verb: 'POST', path: '/api/v1/orders', scenarioName: 'creates order' }
      ],
      scenarioResults: [
        { suite: 'orders', classname: 'OrdersSpec', name: 'lists orders', status: 'pass', durationMs: 150 },
        { suite: 'orders', classname: 'OrdersSpec', name: 'creates order', status: 'pass', durationMs: 420 }
      ]
    }
  })
  assert.equal(run3.status, 201)

  // /health exercises coverage + flaky + regression SQL CTEs on non-empty tables
  const health = await call('GET', `/api/projects/${slugB}/health`, { token: tokenB })
  assert.equal(health.status, 200)
  assert.equal(typeof health.body.score, 'number')
  assert.equal(health.body.basedOn.totalScenariosTracked, 2)
  assert.equal(health.body.basedOn.coverageTargets, 3)

  // /flaky exercises LAG() window query + history hydration + retry hint join on non-empty tables
  const flaky = await call('GET', `/api/projects/${slugB}/flaky`, { token: tokenB })
  assert.equal(flaky.status, 200)
  assert.equal(flaky.body.totalScenariosTracked, 2)
  assert.equal(flaky.body.flaky.length, 1)
  assert.equal(flaky.body.flaky[0].name, 'creates order')
  assert.equal(flaky.body.flaky[0].flipCount, 2)
  assert.equal(flaky.body.flaky[0].passes, 2)
  assert.equal(flaky.body.flaky[0].fails, 1)
  assert.deepEqual(flaky.body.flaky[0].staticHints, ['karate-explicit-sleep'])

  // /slowest exercises PERCENTILE_DISC(0.95) on non-empty scenario_runs
  const slowest = await call('GET', `/api/projects/${slugB}/slowest`, { token: tokenB })
  assert.equal(slowest.status, 200)
  assert.equal(slowest.body.slowest.length, 2)
  assert.equal(slowest.body.slowest[0].name, 'creates order')
  assert.ok(slowest.body.slowest[0].p95Ms >= 420)
  assert.ok(slowest.body.slowest[0].avgMs > slowest.body.slowest[1].avgMs)

  // /branches exercises branch aggregation on non-empty runs
  const branches = await call('GET', `/api/projects/${slugB}/branches`, { token: tokenB })
  assert.equal(branches.status, 200)
  assert.deepEqual(
    branches.body.branches.map((b: { branch: string; runCount: number }) => ({ branch: b.branch, runCount: b.runCount })).sort((a: { branch: string }, b: { branch: string }) => a.branch.localeCompare(b.branch)),
    [{ branch: 'feat/payments', runCount: 1 }, { branch: 'main', runCount: 2 }]
  )

  // /coverage and /coverage-history exercise path-matching and history diffing on non-empty tables
  const coverage = await call('GET', `/api/projects/${slugB}/coverage`, { token: tokenB })
  assert.equal(coverage.status, 200)
  assert.equal(coverage.body.stats.totalTargets, 3)
  assert.equal(coverage.body.stats.coveredCount, 2)
  assert.equal(coverage.body.stats.uncoveredCount, 1)

  const history = await call('GET', `/api/projects/${slugB}/coverage-history`, { token: tokenB })
  assert.equal(history.status, 200)
  assert.equal(history.body.history.length, 3)
  assert.equal(history.body.targetCount, 3)

  // Admin-managed docs cannot be overwritten by a project token on real Postgres
  const adminDoc = await call('POST', `/api/projects/${slugB}/docs`, {
    token: adminToken,
    body: { filename: 'policy.md', contentText: 'admin policy', chunks: [{ index: 0, heading: null, text: 'admin policy' }], source: 'manual' }
  })
  assert.equal(adminDoc.status, 201)
  const tokenOverwrite = await call('POST', `/api/projects/${slugB}/docs`, {
    token: tokenB,
    body: { filename: 'policy.md', contentText: 'hijacked', chunks: [{ index: 0, heading: null, text: 'hijacked' }], source: 'upload' }
  })
  assert.equal(tokenOverwrite.status, 403)
  assert.equal((await call('POST', `/api/projects/${slugB}/docs`, {
    token: tokenB,
    body: { filename: '[codebase-rules]\u200b', contentText: 'x', chunks: [], source: 'upload' }
  })).status, 403)
})

test('a large push is stored completely', { skip }, async () => {
  const issues = Array.from({ length: 9000 }, (_, i) => ({ file: 'a.spec.ts', line: i + 1, rule: 'no-assertion', severity: 'info', message: 'm' }))
  const pushed = await call('POST', '/api/runs', { token: tokenA, body: { projectSlug: slugA, score: 10, filesScanned: 1, issues } })
  assert.equal(pushed.status, 201)
  assert.equal((await call('GET', `/api/runs/${pushed.body.runId}`, { token: tokenA })).body.issues.length, 9000)
})

test('odd query parameters are answered, not crashed on; history views stay available', { skip }, async () => {
  const get = (u: string) => call('GET', u, { token: tokenA })
  assert.equal((await get(`/api/runs?project=${slugA}&limit=abc`)).status, 400)
  for (const u of ['digest?days=abc', 'slowest?limit=abc', 'flaky?minRuns=abc', 'health', 'coverage', 'coverage-history', 'coverage-trend'])
    assert.equal((await get(`/api/projects/${slugA}/${u}`)).status, 200, u)
})

test('errors do not leak internals', { skip }, async () => {
  const res = await call('GET', '/api/runs/not-a-uuid', { token: adminToken })
  assert.ok([400, 404, 500].includes(res.status))
  const text = JSON.stringify(res.body ?? {})
  assert.ok(!/select|from "|stack|at \w+ \(|node_modules/i.test(text), text)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { buildApp } from '../src/app.js'
import Fastify from 'fastify'
import { DEMO_ALLOWED_GET_ROUTES, buildTokenTouchQuery, registerAuthGate } from '../src/gate.js'
import { buildPoolConfig } from '../src/db/index.js'
import { MIGRATION_LOCK_KEY, runMigrationsWithLock } from '../src/db/migrate.js'
import {
  SLUG_RE,
  isValidSlug,
  projectUpdateSchema,
  buildProjectsSummaryQuery
} from '../src/services/projects.js'
import {
  scenarioKey,
  diffScenarioStatuses,
  computeTimingDelta,
  diffScenarioTimings,
  buildPreviousScenarioRunQuery,
  buildSlowestQuery,
  buildFlakyAggregateQuery
} from '../src/services/scenarios.js'
import {
  buildFlakyCountQuery,
  scoreHealthComponents
} from '../src/services/health.js'
import { coverageTargetsSchema, buildCoverageHistoryRunIdsQuery } from '../src/services/coverage.js'
import {
  digestDays,
  resolveDigestWebhook,
  buildDigestRunSummaryQuery,
  buildDigestFlakyTopQuery,
  buildDigestSlowestTopQuery
} from '../src/services/digest.js'
import { docsSchema, buildDocValues, buildListDocsQuery, buildUpsertDocQuery, docsRoutes } from '../src/routes/docs.js'
import { buildListIgnoresQuery, ignoresRoutes } from '../src/routes/ignores.js'
import { buildListGapSuggestionsQuery } from '../src/routes/gaps.js'
import { intakeSchema } from '../src/routes/runs.js'
import { analyticsRoutes } from '../src/routes/analytics.js'
import { sessions } from '../src/session.js'

const dialect = new PgDialect()
const toSqlText = (q: SQL | { toSQL: () => { sql: string; params: unknown[] } }) => {
  if (q instanceof SQL) return dialect.sqlToQuery(q)
  return q.toSQL()
}

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_ID = '22222222-2222-4222-8222-222222222222'

test('SLUG_RE and isValidSlug enforce canonical slug format', () => {
  for (const ok of ['a', 'demo-acme-bank', 'proj_1-2', 'z'.repeat(100)]) {
    assert.equal(SLUG_RE.test(ok), true, ok)
    assert.equal(isValidSlug(ok), true, ok)
  }
  for (const bad of ['', '-leading-dash', '_leading-underscore', 'Upper', 'bad/slug', 'bad slug', 'a'.repeat(101), 'foo.bar']) {
    assert.equal(SLUG_RE.test(bad), false, bad)
    assert.equal(isValidSlug(bad), false, bad)
  }
})

test('input validation schemas enforce explicit .max() bounds', () => {
  const validIssue = { file: 'a.spec.ts', line: 1, rule: 'r', severity: 'info' as const, message: 'ok' }

  // intakeSchema
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', score: 80, filesScanned: 1, issues: [] }).success, true)
  assert.equal(intakeSchema.safeParse({ projectSlug: '-invalid', score: 80, filesScanned: 1, issues: [] }).success, false)
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', projectName: 'x'.repeat(201), score: 80, filesScanned: 1, issues: [] }).success, false)
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', commitSha: 'x'.repeat(101), score: 80, filesScanned: 1, issues: [] }).success, false)
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', branch: 'x'.repeat(201), score: 80, filesScanned: 1, issues: [] }).success, false)
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', score: 80, filesScanned: 1, issues: Array(20_001).fill(validIssue) }).success, false)
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', score: 80, filesScanned: 1, issues: [{ ...validIssue, message: 'm'.repeat(4001) }] }).success, false)
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', score: 80, filesScanned: 1, issues: [{ ...validIssue, file: 'f'.repeat(1025) }] }).success, false)
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', score: 80, filesScanned: 1, issues: [], endpoints: Array(10_001).fill({ verb: 'GET', path: '/a' }) }).success, false)
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', score: 80, filesScanned: 1, issues: [], scenarioResults: Array(20_001).fill({ suite: 's', name: 'n', status: 'pass' }) }).success, false)

  // Accommodates existing 9,000-issue integration test push
  assert.equal(intakeSchema.safeParse({ projectSlug: 'valid-proj', score: 10, filesScanned: 1, issues: Array(9_000).fill(validIssue) }).success, true)

  // coverageTargetsSchema
  assert.equal(coverageTargetsSchema.safeParse({ targets: [{ verb: 'GET', path: '/ok' }] }).success, true)
  assert.equal(coverageTargetsSchema.safeParse({ source: 'x'.repeat(101), targets: [] }).success, false)
  assert.equal(coverageTargetsSchema.safeParse({ targets: Array(10_001).fill({ verb: 'GET', path: '/a' }) }).success, false)
  assert.equal(coverageTargetsSchema.safeParse({ targets: [{ verb: 'GET', path: '/'.repeat(1001) }] }).success, false)
  assert.equal(coverageTargetsSchema.safeParse({ targets: [{ verb: 'V'.repeat(21), path: '/a' }] }).success, false)

  // docsSchema + server-side charCount derivation (no artificial max on ignored charCount)
  const docParsed = docsSchema.safeParse({
    filename: 'spec.md',
    contentText: 'hello world',
    chunks: [{ index: 0, heading: 'Intro', text: 'hello world' }],
    charCount: 8_000_000
  })
  assert.equal(docParsed.success, true)
  if (docParsed.success) {
    const row = buildDocValues(PROJECT_ID, docParsed.data)
    assert.equal(row.charCount, 11, 'charCount must be derived from contentText.length, not client payload')
  }
  assert.equal(docsSchema.safeParse({ filename: 'f'.repeat(501), contentText: 'a', chunks: [] }).success, false)
  assert.equal(docsSchema.safeParse({ filename: 'a.md', contentText: 'a'.repeat(5_000_001), chunks: [] }).success, false)
  assert.equal(docsSchema.safeParse({ filename: 'a.md', contentText: 'a', chunks: Array(5_001).fill({ index: 0, heading: null, text: 'a' }) }).success, false)
  assert.equal(docsSchema.safeParse({ filename: 'a.md', contentText: 'a', chunks: [{ index: 0, heading: null, text: 't'.repeat(200_001) }] }).success, false)

  // projectUpdateSchema
  assert.equal(projectUpdateSchema.safeParse({ name: 'Acme' }).success, true)
  assert.equal(projectUpdateSchema.safeParse({ name: 'n'.repeat(201) }).success, false)
  assert.equal(projectUpdateSchema.safeParse({ slackWebhookUrl: 'https://hooks.slack.com/' + 'a'.repeat(2050) }).success, false)
})

test('write routes reject invalid slugs and invalid payloads before touching the database', async () => {
  const savedPw = process.env.ADMIN_PASSWORD
  process.env.ADMIN_PASSWORD = 'task9-test-password'
  const app = await buildApp({ logger: false })
  const token = sessions.create().token
  const auth = { authorization: `Bearer ${token}` }
  try {
    const badSlugDocs = await app.inject({
      method: 'POST',
      url: '/api/projects/-bad-slug/docs',
      headers: auth,
      payload: { filename: 'a.md', contentText: 'hi', chunks: [] }
    })
    assert.equal(badSlugDocs.statusCode, 400)

    const badBodyDocs = await app.inject({
      method: 'POST',
      url: '/api/projects/valid-slug/docs',
      headers: auth,
      payload: { filename: '', contentText: '' }
    })
    assert.equal(badBodyDocs.statusCode, 400)

    const badSlugRuns = await app.inject({
      method: 'POST',
      url: '/api/runs',
      headers: auth,
      payload: { projectSlug: '-bad-slug', score: 80, filesScanned: 1, issues: [] }
    })
    assert.equal(badSlugRuns.statusCode, 400)

    const badSlugTargets = await app.inject({
      method: 'POST',
      url: '/api/projects/BAD_SLUG/coverage-targets',
      headers: auth,
      payload: { targets: [{ verb: 'GET', path: '/a' }] }
    })
    assert.equal(badSlugTargets.statusCode, 400)

    const badBodyTargets = await app.inject({
      method: 'POST',
      url: '/api/projects/valid-slug/coverage-targets',
      headers: auth,
      payload: { targets: [{ verb: 'GET', path: '/'.repeat(1001) }] }
    })
    assert.equal(badBodyTargets.statusCode, 400)
  } finally {
    sessions.revoke(token)
    await app.close()
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
  }
})

test('scenarioKey, diffScenarioStatuses, computeTimingDelta, and diffScenarioTimings are consistent', () => {
  assert.equal(
    scenarioKey({ suite: 's', classname: null, name: 'n' }),
    scenarioKey({ suite: 's', classname: '', name: 'n' })
  )

  const prev = [
    { suite: 's', classname: null, name: 'passes-now-fails', status: 'pass', failureMessage: null, durationMs: 1000 },
    { suite: 's', classname: null, name: 'still-failing', status: 'fail', failureMessage: 'old', durationMs: 1000 },
    { suite: 's', classname: null, name: 'fixed-one', status: 'error', failureMessage: 'boom', durationMs: 1000 },
    { suite: 's', classname: null, name: 'skipped-after-fail', status: 'fail', failureMessage: 'boom', durationMs: 1000 },
    { suite: 's', classname: null, name: 'borderline-slower', status: 'pass', failureMessage: null, durationMs: 1000 }
  ]
  const curr = [
    { suite: 's', classname: '', name: 'passes-now-fails', status: 'fail', failureMessage: 'new err', durationMs: 1000 },
    { suite: 's', classname: '', name: 'still-failing', status: 'error', failureMessage: 'still', durationMs: 1000 },
    { suite: 's', classname: '', name: 'fixed-one', status: 'pass', failureMessage: null, durationMs: 1000 },
    { suite: 's', classname: '', name: 'skipped-after-fail', status: 'skip', failureMessage: null, durationMs: 1000 },
    { suite: 's', classname: '', name: 'brand-new-fail', status: 'fail', failureMessage: 'boom', durationMs: 500 },
    { suite: 's', classname: '', name: 'borderline-slower', status: 'pass', failureMessage: null, durationMs: 1296 }
  ]

  const statusDiff = diffScenarioStatuses(prev, curr)
  assert.deepEqual(statusDiff.newFailures.map(f => f.name), ['passes-now-fails', 'brand-new-fail'])
  assert.equal(statusDiff.newFailures[0].previousStatus, 'pass')
  assert.equal(statusDiff.newFailures[1].previousStatus, 'missing')
  assert.deepEqual(statusDiff.fixed.map(f => f.name), ['fixed-one'])

  assert.equal(computeTimingDelta(0, 500), null)
  assert.deepEqual(computeTimingDelta(1000, 1296), { deltaMs: 296, deltaPercent: 30 })

  const timingDiff = diffScenarioTimings(prev, curr)
  assert.deepEqual(timingDiff.slower, [
    {
      suite: 's',
      classname: '',
      name: 'borderline-slower',
      previousMs: 1000,
      currentMs: 1296,
      deltaMs: 296,
      deltaPercent: 30
    }
  ])
  assert.deepEqual(timingDiff.faster, [])
})

test('scoreHealthComponents computes weighted health score cleanly', () => {
  const noSpec = scoreHealthComponents({
    staticScore: 80,
    coveragePercent: null,
    flakyCount: 0,
    regressionCount: 0,
    criticals: 0
  })
  // Weights: 30 + 0 + 15 + 10 + 10 = 65; (80*30 + 100*15 + 100*10 + 100*10)/65 = 5900/65 = 90.77 -> 91
  assert.equal(noSpec.score, 91)
  assert.equal(noSpec.components[1].raw, 'no spec')

  const degraded = scoreHealthComponents({
    staticScore: 50,
    coveragePercent: 40,
    flakyCount: 50,
    regressionCount: 50,
    criticals: 50
  })
  // Weights: 95; (50*30 + 40*30 + 0 + 0 + 0)/95 = 2700/95 = 28.42 -> 28
  assert.equal(degraded.score, 28)
})

test('SQL queries use LATERAL, GROUP BY, PERCENTILE_DISC, tuple timestamp comparison, and 5-minute token throttle', () => {
  const projectsSql = toSqlText(buildProjectsSummaryQuery('demo-acme-bank'))
  assert.match(projectsSql.sql, /left join lateral/i)
  assert.doesNotMatch(projectsSql.sql, /array_agg/i)
  assert.match(projectsSql.sql, /"stats"\."run_count"/i)
  assert.match(projectsSql.sql, /"stats"\."last_run_at"/i)
  assert.match(projectsSql.sql, /order by "stats"\."last_run_at" desc nulls last, "projects"\."slug"/i)
  assert.match(projectsSql.sql, /limit \$1/i)
  assert.equal(projectsSql.params[0], 1)
  assert.equal(projectsSql.params[1], 'demo-acme-bank')

  const prevSql = toSqlText(buildPreviousScenarioRunQuery(PROJECT_ID, RUN_ID))
  assert.match(prevSql.sql, /\(\s*"?runs"?\."created_at"\s*,\s*"?runs"?\."id"\s*\)\s*</i)
  assert.match(prevSql.sql, /select\s+\w+\.created_at\s*,\s*\w+\.id\s+from\s+runs/i)
  assert.ok(prevSql.params.includes(RUN_ID))
  assert.equal(prevSql.params.some(p => p instanceof Date), false, 'must not pass JS Date for microsecond comparison')

  const flakyCountSql = toSqlText(buildFlakyCountQuery(PROJECT_ID, RUN_ID))
  assert.match(flakyCountSql.sql, /group by/i)
  assert.match(flakyCountSql.sql, /filter\s*\(\s*where/i)
  assert.match(flakyCountSql.sql, /total_scenarios_tracked/i)
  assert.match(flakyCountSql.sql, /<=/i)

  const slowestSql = toSqlText(buildSlowestQuery(PROJECT_ID, 15, 30))
  assert.match(slowestSql.sql, /percentile_disc\s*\(\s*0\.95\s*\)\s*within group/i)
  assert.match(slowestSql.sql, /group by/i)
  assert.match(slowestSql.sql, /limit/i)
  assert.match(slowestSql.sql, /offset/i)

  const flakySql = toSqlText(buildFlakyAggregateQuery(PROJECT_ID, 3, 50, 10))
  assert.match(flakySql.sql, /group by/i)
  assert.match(flakySql.sql, /seq\s+as\s*\([\s\S]*inner join flaky_keys fk/i)
  assert.match(flakySql.sql, /lag\s*\(\s*case when sr\.status = 'pass' then 'pass' else 'fail' end\s*\)/i)
  assert.match(flakySql.sql, /order by rr\.created_at asc,\s*rr\.id asc,\s*sr\.id asc/i)
  assert.match(flakySql.sql, /status\s*<>\s*'skip'/i)
  assert.match(flakySql.sql, /limit/i)
  assert.match(flakySql.sql, /offset/i)

  const windowStart = new Date('2026-12-01T00:00:00.000Z')
  const digestSummarySql = toSqlText(buildDigestRunSummaryQuery(PROJECT_ID, windowStart))
  assert.match(digestSummarySql.sql, /min\s*\(/i)
  assert.match(digestSummarySql.sql, /max\s*\(/i)
  assert.match(digestSummarySql.sql, /sum\s*\(/i)

  const digestFlakySql = toSqlText(buildDigestFlakyTopQuery(PROJECT_ID, windowStart, 200, 5))
  assert.match(digestFlakySql.sql, /group by/i)
  assert.match(digestFlakySql.sql, /having/i)
  assert.match(digestFlakySql.sql, /limit/i)

  const digestSlowestSql = toSqlText(buildDigestSlowestTopQuery(PROJECT_ID, windowStart, 200, 5))
  assert.match(digestSlowestSql.sql, /group by/i)
  assert.match(digestSlowestSql.sql, /avg\s*\(/i)
  assert.match(digestSlowestSql.sql, /limit/i)

  const touchSql = toSqlText(buildTokenTouchQuery(RUN_ID))
  assert.match(touchSql.sql, /last_used_at["]?\s+is\s+null/i)
  assert.match(touchSql.sql, /interval\s+'5 minutes'/i)
})

test('digest helpers preserve clamping and webhook resolution contract', () => {
  assert.equal(digestDays(undefined), 7)
  assert.equal(digestDays(0), 1)
  assert.equal(digestDays(999), 90)
  assert.equal(resolveDigestWebhook(null).ok, false)
})

test('buildPoolConfig configures bounds and refuses missing DATABASE_URL in production', () => {
  const devCfg = buildPoolConfig({ NODE_ENV: 'development' })
  assert.equal(devCfg.max, 20)
  assert.equal(devCfg.connectionTimeoutMillis, 5_000)
  assert.equal(devCfg.idleTimeoutMillis, 30_000)
  assert.equal(devCfg.statement_timeout, 15_000)
  assert.ok(String(devCfg.connectionString).includes('localhost:5432'))

  const customCfg = buildPoolConfig({
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://prod:secret@db.internal:5432/testpulse',
    DB_POOL_MAX: '35'
  })
  assert.equal(customCfg.max, 35)
  assert.equal(customCfg.connectionString, 'postgres://prod:secret@db.internal:5432/testpulse')

  assert.throws(() => buildPoolConfig({ NODE_ENV: 'production' }), /DATABASE_URL/)
  assert.throws(() => buildPoolConfig({ NODE_ENV: 'production', DATABASE_URL: '   ' }), /DATABASE_URL/)
})

test('runMigrationsWithLock disables statement_timeout, acquires advisory lock, and resets/unlocks in finally', async () => {
  const events: Array<{ sql?: string; params?: unknown[]; event?: string; err?: unknown }> = []
  const fakeClient = {
    async query(sql: string, params?: unknown[]) {
      events.push({ sql, params })
      return { rows: [] }
    },
    release(err?: unknown) {
      events.push({ event: 'release', err })
    }
  }
  const fakePool = {
    async connect() {
      events.push({ event: 'connect' })
      return fakeClient
    }
  }

  // Happy path
  await runMigrationsWithLock(fakePool as never, '/tmp/drizzle', async () => {
    events.push({ event: 'migrate' })
  })
  assert.deepEqual(
    events.map(e => e.event ?? e.sql),
    [
      'connect',
      'SET statement_timeout = 0',
      'SELECT pg_advisory_lock($1)',
      'migrate',
      'SELECT pg_advisory_unlock($1)',
      'RESET statement_timeout',
      'release'
    ]
  )
  assert.deepEqual(events[2].params, [MIGRATION_LOCK_KEY])
  assert.deepEqual(events[4].params, [MIGRATION_LOCK_KEY])
  assert.equal(events[6].err, undefined)

  // Migration throws -> unlock, reset, and release still execute
  events.length = 0
  await assert.rejects(
    runMigrationsWithLock(fakePool as never, '/tmp/drizzle', async () => {
      events.push({ event: 'migrate-fail' })
      throw new Error('boom')
    }),
    /boom/
  )
  assert.deepEqual(
    events.map(e => e.event ?? e.sql),
    [
      'connect',
      'SET statement_timeout = 0',
      'SELECT pg_advisory_lock($1)',
      'migrate-fail',
      'SELECT pg_advisory_unlock($1)',
      'RESET statement_timeout',
      'release'
    ]
  )

  // Unlock throws -> RESET still executes and connection is destroyed via release(err)
  events.length = 0
  const failingUnlockClient = {
    async query(sql: string) {
      events.push({ sql })
      if (sql.includes('unlock')) throw new Error('unlock failed')
      return { rows: [] }
    },
    release(err?: unknown) {
      events.push({ event: 'release', err })
    }
  }
  await runMigrationsWithLock({ async connect() { return failingUnlockClient } } as never, '/tmp/drizzle', async () => {
    events.push({ event: 'migrate' })
  })
  assert.deepEqual(
    events.map(e => e.event ?? e.sql),
    [
      'SET statement_timeout = 0',
      'SELECT pg_advisory_lock($1)',
      'migrate',
      'SELECT pg_advisory_unlock($1)',
      'RESET statement_timeout',
      'release'
    ]
  )
  assert.ok(events[5].err instanceof Error)

  // RESET statement_timeout throws -> connection is destroyed via release(err)
  events.length = 0
  const failingResetClient = {
    async query(sql: string) {
      events.push({ sql })
      if (sql.includes('RESET')) throw new Error('reset failed')
      return { rows: [] }
    },
    release(err?: unknown) {
      events.push({ event: 'release', err })
    }
  }
  await runMigrationsWithLock({ async connect() { return failingResetClient } } as never, '/tmp/drizzle', async () => {
    events.push({ event: 'migrate' })
  })
  assert.equal(events[5].event, 'release')
  assert.ok(events[5].err instanceof Error)
})

test('GET /api/projects/:slug/health returns totalScenariosTracked and coverageTargets in basedOn', async () => {
  const app = Fastify()
  app.addHook('onRequest', async req => { req.auth = { kind: 'admin' } })
  const createdAt = new Date('2026-12-20T10:00:00.000Z')
  await app.register(analyticsRoutes, {
    findProject: async slug => (slug === 'demo' ? { id: PROJECT_ID, slug: 'demo', name: 'Demo', slackWebhookUrl: null } as never : null),
    getLatestRun: async () => ({ id: RUN_ID, createdAt, score: 82, criticalIssues: 1 }),
    computeHealth: async () => ({
      score: 88,
      components: [{ name: 'Static quality', raw: '82/100', score: 82, weight: 30 }],
      totalScenariosTracked: 42,
      coverageTargets: 12
    })
  })
  try {
    const res = await app.inject({ method: 'GET', url: '/api/projects/demo/health' })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), {
      score: 88,
      components: [{ name: 'Static quality', raw: '82/100', score: 82, weight: 30 }],
      basedOn: {
        runId: RUN_ID,
        createdAt: createdAt.toISOString(),
        totalScenariosTracked: 42,
        coverageTargets: 12
      }
    })
  } finally {
    await app.close()
  }
})

test('P1 AppSec #2: project token permissions, private /api/admin/mfa/status, and Cache-Control: no-store', async () => {
  const savedPw = process.env.ADMIN_PASSWORD
  const savedDemo = process.env.DEMO_READ_ONLY
  process.env.ADMIN_PASSWORD = 'appsec-p1-test-password'
  delete process.env.DEMO_READ_ONLY

  const gateApp = Fastify()
  registerAuthGate(gateApp, {
    insecureNoAuth: false,
    tokenSlug: async raw => (raw === 'tp_demo_token' ? 'demo' : null),
    runSlug: async () => null
  })
  const ok = async () => ({ ok: true })
  gateApp.get('/api/projects/:slug/ignores', ok)
  gateApp.post('/api/projects/:slug/ignores', ok)
  gateApp.delete('/api/projects/:slug/ignores/:fingerprint', ok)
  gateApp.get('/api/projects/:slug/docs', ok)
  gateApp.post('/api/projects/:slug/docs', ok)
  gateApp.delete('/api/projects/:slug/docs/:docId', ok)
  gateApp.get('/api/admin/mfa/status', ok)

  const routeApp = Fastify()
  routeApp.addHook('onRequest', async req => { req.auth = { kind: 'token', slug: 'demo' } })
  await routeApp.register(docsRoutes)
  await routeApp.register(ignoresRoutes)

  const fullApp = await buildApp({ logger: false })
  const tokenAuth = { authorization: 'Bearer tp_demo_token' }
  const docPayload = {
    filename: '[codebase] src/app.ts',
    contentText: 'export const x = 1',
    chunks: [{ index: 0, heading: null, text: 'export const x = 1' }],
    source: 'codebase-scan'
  }

  try {
    // Gate blocks mutating ignores, deleting docs, and anonymous /api/admin/mfa/status
    assert.equal((await gateApp.inject({ method: 'POST', url: '/api/projects/demo/ignores', headers: tokenAuth, payload: {} })).statusCode, 403)
    assert.equal((await gateApp.inject({ method: 'DELETE', url: '/api/projects/demo/ignores/abc123', headers: tokenAuth })).statusCode, 403)
    assert.equal((await gateApp.inject({ method: 'DELETE', url: '/api/projects/demo/docs/00000000-0000-0000-0000-000000000000', headers: tokenAuth })).statusCode, 403)
    assert.equal((await gateApp.inject({ method: 'GET', url: '/api/admin/mfa/status' })).statusCode, 401)
    assert.equal((await gateApp.inject({ method: 'GET', url: '/api/admin/mfa/status', headers: tokenAuth })).statusCode, 403)

    // Gate still allows GET ignores/docs and POST codebase-scan docs for project tokens
    assert.equal((await gateApp.inject({ method: 'GET', url: '/api/projects/demo/ignores', headers: tokenAuth })).statusCode, 200)
    assert.equal((await gateApp.inject({ method: 'GET', url: '/api/projects/demo/docs', headers: tokenAuth })).statusCode, 200)
    assert.equal((await gateApp.inject({ method: 'POST', url: '/api/projects/demo/docs', headers: tokenAuth, payload: docPayload })).statusCode, 200)

    // Route-level double guard blocks tokens even if gate were bypassed
    assert.equal((await routeApp.inject({ method: 'POST', url: '/api/projects/demo/ignores', payload: { fingerprint: 'abcdef123456' } })).statusCode, 403)
    assert.equal((await routeApp.inject({ method: 'DELETE', url: '/api/projects/demo/ignores/abc123' })).statusCode, 403)
    assert.equal((await routeApp.inject({ method: 'DELETE', url: '/api/projects/demo/docs/00000000-0000-0000-0000-000000000000' })).statusCode, 403)

    // Reserved codebase extraction docs rejected for tokens (including invisible Unicode chars and repo-scan source)
    for (const reserved of [
      { ...docPayload, filename: '[codebase-rules]', source: 'upload' },
      { ...docPayload, filename: ' [CODEBASE-RULES] ', source: 'upload' },
      { ...docPayload, filename: '[codebase-rules]\u200b', source: 'upload' },
      { ...docPayload, filename: '\ufeff[code\u200cbase-rules]\u0007', source: 'upload' },
      { ...docPayload, filename: 'rules.md', source: 'codebase-scan-extract' },
      { ...docPayload, filename: 'rules.md', source: ' CODEBASE-SCAN-EXTRACT ' },
      { ...docPayload, filename: 'rules.md', source: 'codebase-scan-extract\u200b' },
      { ...docPayload, filename: 'notes.md', source: 'repo-scan' },
      { ...docPayload, filename: 'notes.md', source: 'repo\u200b-scan' },
      { ...docPayload, filename: 'notes.md', source: 'admin' },
      { ...docPayload, filename: 'notes.md', source: ' ADMIN ' },
      { ...docPayload, filename: 'notes.md', source: 'admin\u200b' },
      { ...docPayload, filename: 'notes.md', source: 'manual' },
      { ...docPayload, filename: 'notes.md', source: ' MANUAL ' }
    ]) {
      const res = await routeApp.inject({ method: 'POST', url: '/api/projects/demo/docs', payload: reserved })
      assert.equal(res.statusCode, 403, `expected 403 for ${JSON.stringify(reserved.filename)} / ${JSON.stringify(reserved.source)}`)
      assert.deepEqual(res.json(), { error: 'This document is reserved for admin codebase extraction' })
    }

    // Full app enforces 401 on /api/admin/mfa/status and sets Cache-Control: no-store on /api/*
    const mfaRes = await fullApp.inject({ method: 'GET', url: '/api/admin/mfa/status' })
    assert.equal(mfaRes.statusCode, 401)
    assert.equal(mfaRes.headers['cache-control'], 'no-store')

    const sessionRes = await fullApp.inject({ method: 'GET', url: '/api/admin/session' })
    assert.equal(sessionRes.statusCode, 200)
    assert.equal(sessionRes.headers['cache-control'], 'no-store')
  } finally {
    await gateApp.close()
    await routeApp.close()
    await fullApp.close()
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
    if (savedDemo === undefined) delete process.env.DEMO_READ_ONLY
    else process.env.DEMO_READ_ONLY = savedDemo
  }
})

test('all split route plugins register every DEMO_ALLOWED_GET_ROUTES and write endpoint', async () => {
  const app = await buildApp({ logger: false })
  try {
    for (const route of DEMO_ALLOWED_GET_ROUTES) {
      assert.equal(app.hasRoute({ method: 'GET', url: route }), true, `missing GET ${route}`)
    }
    const requiredRoutes: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string]> = [
      ['POST', '/api/runs'],
      ['PATCH', '/api/projects/:slug'],
      ['POST', '/api/projects/:slug/digest/send'],
      ['POST', '/api/projects/:slug/coverage-targets'],
      ['POST', '/api/projects/:slug/docs'],
      ['DELETE', '/api/projects/:slug/docs/:docId'],
      ['POST', '/api/projects/:slug/ignores'],
      ['DELETE', '/api/projects/:slug/ignores/:fingerprint']
    ]
    for (const [method, url] of requiredRoutes) {
      assert.equal(app.hasRoute({ method, url }), true, `missing ${method} ${url}`)
    }
  } finally {
    await app.close()
  }
})

test('POST /docs prevents project tokens from overwriting admin-managed documents while allowing admins and non-admin docs', async () => {
  const payload = {
    filename: 'spec.md',
    contentText: 'updated text',
    chunks: [{ index: 0, heading: null, text: 'updated text' }],
    source: 'upload'
  }

  for (const existingSource of ['codebase-scan-extract', 'repo-scan', 'admin', 'manual']) {
    let upsertCalls = 0
    const tokenApp = Fastify()
    tokenApp.addHook('onRequest', async req => { req.auth = { kind: 'token', slug: 'demo' } })
    await tokenApp.register(docsRoutes, {
      upsertProject: async () => ({ id: PROJECT_ID, slug: 'demo', name: 'Demo' }) as never,
      findExistingDocSource: async () => existingSource,
      upsertDoc: async () => { upsertCalls++; return { id: RUN_ID, inserted: false } }
    })
    try {
      const res = await tokenApp.inject({ method: 'POST', url: '/api/projects/demo/docs', payload })
      assert.equal(res.statusCode, 403, `token must not overwrite ${existingSource} doc`)
      assert.deepEqual(res.json(), { error: 'Project tokens cannot overwrite admin-managed documents' })
      assert.equal(upsertCalls, 0)
    } finally {
      await tokenApp.close()
    }
  }

  // Project token CAN overwrite non-admin doc ('upload' / 'codebase-scan') or create new doc (null)
  for (const existingSource of [null, 'upload', 'codebase-scan']) {
    let upsertCalls = 0
    const tokenApp = Fastify()
    tokenApp.addHook('onRequest', async req => { req.auth = { kind: 'token', slug: 'demo' } })
    await tokenApp.register(docsRoutes, {
      upsertProject: async () => ({ id: PROJECT_ID, slug: 'demo', name: 'Demo' }) as never,
      findExistingDocSource: async () => existingSource,
      upsertDoc: async () => { upsertCalls++; return { id: RUN_ID, inserted: existingSource === null } }
    })
    try {
      const res = await tokenApp.inject({ method: 'POST', url: '/api/projects/demo/docs', payload })
      assert.equal(res.statusCode, existingSource === null ? 201 : 200)
      assert.equal(upsertCalls, 1)
    } finally {
      await tokenApp.close()
    }
  }

  // Admin session CAN overwrite admin-managed doc
  let adminUpsertCalls = 0
  const adminApp = Fastify()
  adminApp.addHook('onRequest', async req => { req.auth = { kind: 'admin' } })
  await adminApp.register(docsRoutes, {
    upsertProject: async () => ({ id: PROJECT_ID, slug: 'demo', name: 'Demo' }) as never,
    findExistingDocSource: async () => 'manual',
    upsertDoc: async (_values, allowAdminOverwrite) => {
      assert.equal(allowAdminOverwrite, true)
      adminUpsertCalls++
      return { id: RUN_ID, inserted: false }
    }
  })
  try {
    const res = await adminApp.inject({ method: 'POST', url: '/api/projects/demo/docs', payload })
    assert.equal(res.statusCode, 200)
    assert.equal(adminUpsertCalls, 1)
  } finally {
    await adminApp.close()
  }

  // Atomic TOCTOU guard: if upsertDoc returns undefined (0 rows updated due to setWhere conflict race), return 403
  const raceApp = Fastify()
  raceApp.addHook('onRequest', async req => { req.auth = { kind: 'token', slug: 'demo' } })
  await raceApp.register(docsRoutes, {
    upsertProject: async () => ({ id: PROJECT_ID, slug: 'demo', name: 'Demo' }) as never,
    findExistingDocSource: async () => null,
    upsertDoc: async (_values, allowAdminOverwrite) => {
      assert.equal(allowAdminOverwrite, false)
      return undefined
    }
  })
  try {
    const res = await raceApp.inject({ method: 'POST', url: '/api/projects/demo/docs', payload })
    assert.equal(res.statusCode, 403)
    assert.deepEqual(res.json(), { error: 'Project tokens cannot overwrite admin-managed documents' })
  } finally {
    await raceApp.close()
  }

  // Verify buildUpsertDocQuery emits atomic setWhere predicate for non-admin writes and omits it for admin
  const sampleValues = buildDocValues(PROJECT_ID, {
    filename: 'spec.md',
    contentText: 'hello',
    chunks: [],
    source: 'upload'
  })
  const tokenUpsertSql = toSqlText(buildUpsertDocQuery(sampleValues, false))
  assert.match(tokenUpsertSql.sql, /on conflict.*do update set.*where lower\(btrim\("project_docs"\."source"\)\) not in \('codebase-scan-extract', 'repo-scan', 'admin', 'manual'\)/i)
  const adminUpsertSql = toSqlText(buildUpsertDocQuery(sampleValues, true))
  assert.doesNotMatch(adminUpsertSql.sql, /not in \('codebase-scan-extract'/i)
})

test('bounded SQL LIMIT queries enforce caps on docs, ignores, gap-suggestions, and coverage-history', () => {
  const docsSql = toSqlText(buildListDocsQuery(PROJECT_ID))
  assert.match(docsSql.sql, /limit \$/i)
  assert.ok(docsSql.params.includes(500))

  const ignoresSql = toSqlText(buildListIgnoresQuery(PROJECT_ID))
  assert.match(ignoresSql.sql, /limit \$/i)
  assert.ok(ignoresSql.params.includes(1000))

  const gapsSql = toSqlText(buildListGapSuggestionsQuery(PROJECT_ID))
  assert.match(gapsSql.sql, /limit \$/i)
  assert.ok(gapsSql.params.includes(500))

  const historyIdsSql = toSqlText(buildCoverageHistoryRunIdsQuery(PROJECT_ID, 25, 10))
  assert.match(historyIdsSql.sql, /limit \$/i)
  assert.match(historyIdsSql.sql, /offset \$/i)
  assert.ok(historyIdsSql.params.includes(25))
  assert.ok(historyIdsSql.params.includes(10))
})

test('analyticsRoutes uses injected findProject across all 6 routes', async () => {
  const seenSlugs: string[] = []
  const app = Fastify()
  app.addHook('onRequest', async req => { req.auth = { kind: 'admin' } })
  await app.register(analyticsRoutes, {
    findProject: async (slug) => { seenSlugs.push(slug); return undefined }
  })
  try {
    const routes: Array<['GET' | 'POST', string]> = [
      ['GET', '/api/projects/missing/slowest'],
      ['GET', '/api/projects/missing/flaky'],
      ['GET', '/api/projects/missing/health'],
      ['GET', '/api/projects/missing/health-trend'],
      ['GET', '/api/projects/missing/digest'],
      ['POST', '/api/projects/missing/digest/send']
    ]
    for (const [method, url] of routes) {
      const res = await app.inject({ method, url, payload: method === 'POST' ? {} : undefined })
      assert.equal(res.statusCode, 404, `${method} ${url} must use injected lookupProject`)
      assert.deepEqual(res.json(), { error: 'project not found' })
    }
    assert.equal(seenSlugs.length, 6)
  } finally {
    await app.close()
  }
})

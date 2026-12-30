import { eq } from 'drizzle-orm'
import { db, pool } from './index.js'
import {
  projects,
  runs,
  issues,
  runEndpoints,
  scenarioRuns,
  coverageTargets,
  gapSuggestions
} from './schema.js'
import { scoreHealthComponents } from '../services/health.js'
import { diffScenarioStatuses, type ScenarioStatusRow } from '../services/scenarios.js'

const PROJECT_SLUG = 'demo-acme-bank'
const PROJECT_NAME = 'Acme demo data'

interface DemoIssue {
  file: string
  line: number
  rule: string
  severity: 'critical' | 'warning' | 'info'
  message: string
  scenarioName?: string
}

interface DemoScenario {
  suite: string
  classname: string | null
  name: string
  status: 'pass' | 'fail' | 'skip' | 'error'
  durationMs: number
  failureMessage?: string | null
}

export interface DemoRun {
  daysAgo: number
  score: number
  critical: number
  warning: number
  info: number
  filesScanned: number
  commitSha: string
  branch: string
  endpointsCovered: Array<{ verb: string; path: string; scenarioName: string }>
  exampleIssues: DemoIssue[]
  scenarioResults: DemoScenario[]
}

const DEMO_TARGETS = [
  { verb: 'GET', path: '/bookings', domain: 'booking', summary: 'List bookings' },
  { verb: 'POST', path: '/bookings', domain: 'booking', summary: 'Create booking application' },
  { verb: 'GET', path: '/bookings/:id', domain: 'booking', summary: 'Get booking by id' },
  { verb: 'DELETE', path: '/bookings/:id', domain: 'booking', summary: 'Cancel booking' },
  { verb: 'POST', path: '/transfers', domain: 'transfer', summary: 'Initiate money transfer' },
  { verb: 'GET', path: '/transfers/:id', domain: 'transfer', summary: 'Transfer status' },
  { verb: 'POST', path: '/auth/login', domain: 'auth', summary: 'Login with credentials' },
  { verb: 'POST', path: '/auth/refresh', domain: 'auth', summary: 'Refresh access token' },
  { verb: 'GET', path: '/users/me', domain: 'user', summary: 'Current user profile' }
]

function makeDemoRun(spec: Omit<DemoRun, 'critical' | 'warning' | 'info'>): DemoRun {
  return {
    ...spec,
    critical: spec.exampleIssues.filter(i => i.severity === 'critical').length,
    warning: spec.exampleIssues.filter(i => i.severity === 'warning').length,
    info: spec.exampleIssues.filter(i => i.severity === 'info').length
  }
}

export const DEMO_RUNS: DemoRun[] = [
  makeDemoRun({
    daysAgo: 21, score: 34, filesScanned: 58, commitSha: 'a1b2c3d', branch: 'main',
    endpointsCovered: [
      { verb: 'GET', path: '/bookings', scenarioName: 'list bookings as admin' },
      { verb: 'POST', path: '/auth/login', scenarioName: 'valid login returns token' }
    ],
    exampleIssues: [
      { file: 'tests/booking/listBookings.feature', line: 12, rule: 'karate-no-assertion', severity: 'critical', message: 'Scenario has no Then, no match/status/assert', scenarioName: 'list bookings as admin' },
      { file: 'e2e/bookings/checkout.spec.ts', line: 34, rule: 'tautological-assertion', severity: 'critical', message: 'Assertion expect(true).toBe(true) can never fail', scenarioName: 'create booking with valid inputs' },
      { file: 'e2e/transfers/settle.spec.ts', line: 51, rule: 'swallowed-error', severity: 'critical', message: 'Empty catch block silences transfer assertion failure', scenarioName: 'transfer status progresses to SETTLED' },
      { file: 'tests/auth/login.feature', line: 20, rule: 'karate-explicit-sleep', severity: 'warning', message: 'helpers.sleep(2000) — use retry', scenarioName: 'valid login returns token' },
      { file: 'e2e/bookings/checkout.spec.ts', line: 19, rule: 'no-hard-wait', severity: 'warning', message: 'page.waitForTimeout(3000) — use auto-waiting locators', scenarioName: 'create booking with valid inputs' },
      { file: 'e2e/users/profile.spec.ts', line: 28, rule: 'weak-assertion-only', severity: 'warning', message: 'Only toBeDefined() assertions — response payload values are not verified', scenarioName: 'returns current user profile' },
      { file: 'e2e/bookings/summary.spec.ts', line: 41, rule: 'snapshot-only', severity: 'info', message: 'Test relies solely on snapshot assertions' }
    ],
    scenarioResults: [
      { suite: 'bookings', classname: 'BookingFeature', name: 'list bookings as admin', status: 'pass', durationMs: 310 },
      { suite: 'bookings', classname: 'e2e/bookings/checkout.spec.ts', name: 'create booking with valid inputs', status: 'pass', durationMs: 1420 },
      { suite: 'transfers', classname: 'TransferFeature', name: 'transfer status progresses to SETTLED', status: 'fail', durationMs: 2890, failureMessage: 'expected status SETTLED after 2000ms sleep, got PENDING' },
      { suite: 'transfers', classname: 'e2e/transfers/settle.spec.ts', name: 'creates transfer', status: 'pass', durationMs: 1750 },
      { suite: 'auth', classname: 'AuthFeature', name: 'valid login returns token', status: 'pass', durationMs: 220 },
      { suite: 'users', classname: 'e2e/users/profile.spec.ts', name: 'returns current user profile', status: 'pass', durationMs: 490 }
    ]
  }),
  makeDemoRun({
    daysAgo: 14, score: 48, filesScanned: 60, commitSha: 'b2c3d4e', branch: 'main',
    endpointsCovered: [
      { verb: 'GET', path: '/bookings', scenarioName: 'list bookings as admin' },
      { verb: 'POST', path: '/bookings', scenarioName: 'create booking with valid inputs' },
      { verb: 'POST', path: '/auth/login', scenarioName: 'valid login returns token' }
    ],
    exampleIssues: [
      { file: 'e2e/transfers/settle.spec.ts', line: 51, rule: 'swallowed-error', severity: 'critical', message: 'Empty catch block silences transfer assertion failure', scenarioName: 'transfer status progresses to SETTLED' },
      { file: 'e2e/bookings/checkout.spec.ts', line: 44, rule: 'no-assertion', severity: 'critical', message: 'Test submits booking form without verifying the outcome', scenarioName: 'create booking with valid inputs' },
      { file: 'tests/booking/createBooking.feature', line: 18, rule: 'karate-explicit-sleep', severity: 'warning', message: 'helpers.sleep(3000) — use retry', scenarioName: 'create booking with valid inputs' },
      { file: 'tests/transfers/createTransfer.feature', line: 33, rule: 'karate-explicit-sleep', severity: 'warning', message: 'helpers.sleep(2000) — use retry', scenarioName: 'transfer status progresses to SETTLED' },
      { file: 'e2e/users/profile.spec.ts', line: 28, rule: 'weak-assertion-only', severity: 'warning', message: 'Only toBeTruthy() assertions — user fields are not verified', scenarioName: 'returns current user profile' },
      { file: 'e2e/bookings/summary.spec.ts', line: 41, rule: 'snapshot-only', severity: 'info', message: 'Test relies solely on snapshot assertions' }
    ],
    scenarioResults: [
      { suite: 'bookings', classname: 'BookingFeature', name: 'list bookings as admin', status: 'pass', durationMs: 325 },
      { suite: 'bookings', classname: 'e2e/bookings/checkout.spec.ts', name: 'create booking with valid inputs', status: 'fail', durationMs: 3150, failureMessage: 'Timed out waiting for booking confirmation banner' },
      { suite: 'transfers', classname: 'TransferFeature', name: 'transfer status progresses to SETTLED', status: 'pass', durationMs: 2410 },
      { suite: 'transfers', classname: 'e2e/transfers/settle.spec.ts', name: 'creates transfer', status: 'pass', durationMs: 1810 },
      { suite: 'auth', classname: 'AuthFeature', name: 'valid login returns token', status: 'pass', durationMs: 205 },
      { suite: 'users', classname: 'e2e/users/profile.spec.ts', name: 'returns current user profile', status: 'pass', durationMs: 470 }
    ]
  }),
  makeDemoRun({
    daysAgo: 7, score: 61, filesScanned: 64, commitSha: 'c3d4e5f', branch: 'main',
    endpointsCovered: [
      { verb: 'GET', path: '/bookings', scenarioName: 'list bookings as admin' },
      { verb: 'POST', path: '/bookings', scenarioName: 'create booking with valid inputs' },
      { verb: 'GET', path: '/bookings/:id', scenarioName: 'retrieves booking by id' },
      { verb: 'POST', path: '/auth/login', scenarioName: 'valid login returns token' },
      { verb: 'GET', path: '/users/me', scenarioName: 'returns current user profile' }
    ],
    exampleIssues: [
      { file: 'tests/transfers/createTransfer.feature', line: 25, rule: 'karate-no-assertion', severity: 'critical', message: 'Scenario "happy path" has no assertions', scenarioName: 'creates transfer' },
      { file: 'tests/transfers/createTransfer.feature', line: 33, rule: 'karate-explicit-sleep', severity: 'warning', message: 'helpers.sleep(2000) — use retry', scenarioName: 'transfer status progresses to SETTLED' },
      { file: 'e2e/bookings/checkout.spec.ts', line: 22, rule: 'no-hard-wait', severity: 'warning', message: 'page.waitForTimeout(1500) — use auto-waiting locators', scenarioName: 'create booking with valid inputs' },
      { file: 'e2e/transfers/settle.spec.ts', line: 17, rule: 'broad-status-assertion', severity: 'warning', message: 'expect(res.status()).toBeLessThan(500) accepts 4xx errors as passing' },
      { file: 'e2e/bookings/summary.spec.ts', line: 41, rule: 'snapshot-only', severity: 'info', message: 'Test relies solely on snapshot assertions' }
    ],
    scenarioResults: [
      { suite: 'bookings', classname: 'BookingFeature', name: 'list bookings as admin', status: 'pass', durationMs: 300 },
      { suite: 'bookings', classname: 'e2e/bookings/checkout.spec.ts', name: 'create booking with valid inputs', status: 'pass', durationMs: 1380 },
      { suite: 'transfers', classname: 'TransferFeature', name: 'transfer status progresses to SETTLED', status: 'fail', durationMs: 2940, failureMessage: 'expected status SETTLED after 2000ms sleep, got PENDING' },
      { suite: 'transfers', classname: 'e2e/transfers/settle.spec.ts', name: 'creates transfer', status: 'pass', durationMs: 1840 },
      { suite: 'auth', classname: 'AuthFeature', name: 'valid login returns token', status: 'pass', durationMs: 215 },
      { suite: 'users', classname: 'e2e/users/profile.spec.ts', name: 'returns current user profile', status: 'pass', durationMs: 460 }
    ]
  }),
  makeDemoRun({
    daysAgo: 2, score: 72, filesScanned: 66, commitSha: 'd4e5f6a', branch: 'main',
    endpointsCovered: [
      { verb: 'GET', path: '/bookings', scenarioName: 'list bookings as admin' },
      { verb: 'POST', path: '/bookings', scenarioName: 'create booking with valid inputs' },
      { verb: 'GET', path: '/bookings/:id', scenarioName: 'retrieves booking by id' },
      { verb: 'POST', path: '/transfers', scenarioName: 'creates transfer' },
      { verb: 'GET', path: '/transfers/:id', scenarioName: 'transfer status progresses to SETTLED' },
      { verb: 'POST', path: '/auth/login', scenarioName: 'valid login returns token' },
      { verb: 'POST', path: '/auth/refresh', scenarioName: 'refresh with valid refresh token' },
      { verb: 'GET', path: '/users/me', scenarioName: 'returns current user profile' }
    ],
    exampleIssues: [
      { file: 'e2e/transfers/settle.spec.ts', line: 47, rule: 'swallowed-error', severity: 'critical', message: 'Promise .catch(() => {}) silences settlement verification error', scenarioName: 'transfer status progresses to SETTLED' },
      { file: 'tests/transfers/createTransfer.feature', line: 42, rule: 'karate-hardcoded-uuid', severity: 'warning', message: 'Hardcoded UUID a1b2... use karate.uuid()' },
      { file: 'tests/transfers/createTransfer.feature', line: 54, rule: 'karate-explicit-sleep', severity: 'warning', message: 'helpers.sleep(2000) — use retry', scenarioName: 'transfer status progresses to SETTLED' },
      { file: 'e2e/bookings/checkout.spec.ts', line: 27, rule: 'broad-status-assertion', severity: 'warning', message: 'expect([200, 201, 400]).toContain(res.status()) mixes 2xx and 4xx outcomes' },
      { file: 'e2e/bookings/summary.spec.ts', line: 41, rule: 'snapshot-only', severity: 'info', message: 'Test relies solely on snapshot assertions' }
    ],
    scenarioResults: [
      { suite: 'bookings', classname: 'BookingFeature', name: 'list bookings as admin', status: 'pass', durationMs: 315 },
      { suite: 'bookings', classname: 'e2e/bookings/checkout.spec.ts', name: 'create booking with valid inputs', status: 'pass', durationMs: 1320 },
      { suite: 'transfers', classname: 'TransferFeature', name: 'transfer status progresses to SETTLED', status: 'fail', durationMs: 2860, failureMessage: 'expected status SETTLED after 2000ms sleep, got PENDING' },
      { suite: 'transfers', classname: 'e2e/transfers/settle.spec.ts', name: 'creates transfer', status: 'pass', durationMs: 1860 },
      { suite: 'auth', classname: 'AuthFeature', name: 'valid login returns token', status: 'pass', durationMs: 210 },
      { suite: 'users', classname: 'e2e/users/profile.spec.ts', name: 'returns current user profile', status: 'pass', durationMs: 480 }
    ]
  }),
  makeDemoRun({
    daysAgo: 1, score: 88, filesScanned: 68, commitSha: 'e5f6a7b', branch: 'feat/security-checks',
    endpointsCovered: [
      { verb: 'GET', path: '/bookings', scenarioName: 'list bookings as admin' },
      { verb: 'POST', path: '/bookings', scenarioName: 'create booking with valid inputs' },
      { verb: 'GET', path: '/bookings/:id', scenarioName: 'retrieves booking by id' },
      { verb: 'POST', path: '/transfers', scenarioName: 'creates transfer' },
      { verb: 'GET', path: '/transfers/:id', scenarioName: 'transfer status progresses to SETTLED' },
      { verb: 'POST', path: '/auth/login', scenarioName: 'valid login returns token' },
      { verb: 'POST', path: '/auth/refresh', scenarioName: 'refresh with valid refresh token' },
      { verb: 'GET', path: '/users/me', scenarioName: 'returns current user profile' }
    ],
    exampleIssues: [
      { file: 'tests/transfers/createTransfer.feature', line: 42, rule: 'karate-hardcoded-uuid', severity: 'warning', message: 'Hardcoded UUID a1b2... use karate.uuid()' },
      { file: 'e2e/bookings/summary.spec.ts', line: 41, rule: 'snapshot-only', severity: 'info', message: 'Test relies solely on snapshot assertions' }
    ],
    scenarioResults: [
      { suite: 'bookings', classname: 'BookingFeature', name: 'list bookings as admin', status: 'pass', durationMs: 295 },
      { suite: 'bookings', classname: 'e2e/bookings/checkout.spec.ts', name: 'create booking with valid inputs', status: 'pass', durationMs: 1290 },
      { suite: 'transfers', classname: 'TransferFeature', name: 'transfer status progresses to SETTLED', status: 'pass', durationMs: 1450 },
      { suite: 'transfers', classname: 'e2e/transfers/settle.spec.ts', name: 'creates transfer', status: 'pass', durationMs: 920 },
      { suite: 'auth', classname: 'AuthFeature', name: 'valid login returns token', status: 'pass', durationMs: 195 },
      { suite: 'users', classname: 'e2e/users/profile.spec.ts', name: 'returns current user profile', status: 'pass', durationMs: 455 }
    ]
  })
]

const GAP_SAMPLES: Record<string, Array<{ title: string; rationale: string; severity: 'critical' | 'warning' | 'info'; steps: string[] }>> = {
  'POST /bookings': [
    {
      title: 'Rejects booking creation with missing authentication token',
      rationale: 'Unauthenticated access could allow anyone to create bookings against another user.',
      severity: 'critical',
      steps: [
        'Given no authentication token is set',
        'When a POST request is made to /bookings with a valid body',
        'Then the response status code is 401',
        'And no booking is created in the system'
      ]
    },
    {
      title: 'Rejects booking with amount below required minimum',
      rationale: 'Business rule: minimum booking amount must be enforced at the API layer.',
      severity: 'warning',
      steps: [
        'Given a valid authenticated user',
        'When a POST request is made to /bookings with amount: 1',
        'Then the response status code is 422',
        'And error.code is "AMOUNT_BELOW_MINIMUM"'
      ]
    }
  ],
  'DELETE /bookings/:id': [
    {
      title: 'Prevents cross-tenant booking cancellation',
      rationale: 'Cancelling a booking belonging to another tenant is a data-integrity breach.',
      severity: 'critical',
      steps: [
        'Given a booking belonging to Tenant A',
        'And a valid authentication token for a user in Tenant B',
        'When a DELETE request is made to /bookings/:id for that booking',
        'Then the response status code is 403 or 404',
        'And the booking is not cancelled'
      ]
    }
  ],
  'POST /auth/refresh': [
    {
      title: 'Rejects expired refresh tokens',
      rationale: 'Expired refresh tokens must not mint new access tokens — otherwise indefinite session.',
      severity: 'critical',
      steps: [
        'Given a refresh token issued more than 30 days ago',
        'When a POST request is made to /auth/refresh with that token',
        'Then the response status code is 401',
        'And error.code is "TOKEN_EXPIRED"'
      ]
    }
  ]
}

function toStatusRows(scenarios: DemoScenario[]): ScenarioStatusRow[] {
  return scenarios.map(sr => ({
    suite: sr.suite,
    classname: sr.classname,
    name: sr.name,
    status: sr.status,
    failureMessage: sr.failureMessage ?? null
  }))
}

export function computeDemoRunHealthScores(
  demoRuns: DemoRun[] = DEMO_RUNS,
  totalTargets = DEMO_TARGETS.length
): Array<{ healthScore: number; coveragePercent: number | null; flakyCount: number; regressionCount: number }> {
  const coveredKeys = new Set<string>()
  const seenHistory = new Map<string, { total: number; pass: number; fail: number }>()
  let prevScenarios: ScenarioStatusRow[] | null = null

  return demoRuns.map(r => {
    for (const e of r.endpointsCovered) coveredKeys.add(`${e.verb} ${e.path}`)
    for (const sr of r.scenarioResults) {
      const key = `${sr.suite}::${sr.classname ?? ''}::${sr.name}`
      const st = seenHistory.get(key) ?? { total: 0, pass: 0, fail: 0 }
      st.total++
      if (sr.status === 'pass') st.pass++
      if (sr.status === 'fail' || sr.status === 'error') st.fail++
      seenHistory.set(key, st)
    }
    const flakyCount = [...seenHistory.values()].filter(s => s.total >= 3 && s.pass > 0 && s.fail > 0).length
    const coveragePercent = totalTargets > 0
      ? Math.round((coveredKeys.size / totalTargets) * 100)
      : null
    const currScenarios = toStatusRows(r.scenarioResults)
    const regressionCount = prevScenarios
      ? diffScenarioStatuses(prevScenarios, currScenarios).newFailures.length
      : 0
    prevScenarios = currScenarios

    const { score: healthScore } = scoreHealthComponents({
      staticScore: r.score,
      coveragePercent,
      flakyCount,
      regressionCount,
      criticals: r.critical
    })
    return { healthScore, coveragePercent, flakyCount, regressionCount }
  })
}

export async function seed(opts: { onlyIfMissing?: boolean } = {}) {
  await db.transaction(async (tx) => {
    if (opts.onlyIfMissing) {
      console.log('⏳ seeding demo project…')
    } else {
      console.log('⏳ cleaning existing demo data…')
      const deleted = await tx.delete(projects).where(eq(projects.slug, PROJECT_SLUG)).returning({ id: projects.id })
      if (deleted.length > 0) {
        console.log('   removed previous demo project (cascades cleared)')
      }
    }

    const [project] = await tx
      .insert(projects)
      .values({ slug: PROJECT_SLUG, name: PROJECT_NAME })
      .onConflictDoNothing({ target: projects.slug })
      .returning()

    if (!project) {
      console.log(`Demo project "${PROJECT_SLUG}" already exists, skipping seed.`)
      return
    }
    console.log(`✓ project: ${project.slug}`)

    console.log('⏳ seeding coverage targets…')
    const targetRows = await tx
      .insert(coverageTargets)
      .values(DEMO_TARGETS.map(t => ({
        projectId: project.id,
        verb: t.verb,
        path: t.path,
        domain: t.domain,
        summary: t.summary,
        source: 'demo-seed'
      })))
      .onConflictDoNothing()
      .returning()
    console.log(`✓ ${targetRows.length} coverage targets`)

    console.log('⏳ seeding runs + endpoints + issues + scenarios…')
    const computedHealth = computeDemoRunHealthScores(DEMO_RUNS, DEMO_TARGETS.length)
    for (let i = 0; i < DEMO_RUNS.length; i++) {
      const r = DEMO_RUNS[i]
      const { healthScore } = computedHealth[i]
      const createdAt = new Date(Date.now() - r.daysAgo * 24 * 60 * 60 * 1000)
      const totalIssues = r.critical + r.warning + r.info
      const [run] = await tx
        .insert(runs)
        .values({
          projectId: project.id,
          commitSha: r.commitSha,
          branch: r.branch,
          score: r.score,
          healthScore,
          totalIssues,
          criticalIssues: r.critical,
          filesScanned: r.filesScanned,
          createdAt
        })
        .onConflictDoNothing()
        .returning()
      if (!run) continue

      if (r.exampleIssues.length > 0) {
        await tx.insert(issues).values(r.exampleIssues.map((i, idx) => ({
          runId: run.id,
          file: i.file,
          line: i.line,
          rule: i.rule,
          severity: i.severity,
          message: i.message,
          scenarioName: i.scenarioName ?? null,
          fingerprint: `demo-${run.id.slice(0, 8)}-${idx}-${i.line}`
        }))).onConflictDoNothing()
      }

      if (r.endpointsCovered.length > 0) {
        await tx.insert(runEndpoints).values(r.endpointsCovered.map(e => ({
          runId: run.id,
          verb: e.verb,
          path: e.path,
          scenarioName: e.scenarioName
        }))).onConflictDoNothing()
      }

      if (r.scenarioResults.length > 0) {
        await tx.insert(scenarioRuns).values(r.scenarioResults.map(sr => ({
          runId: run.id,
          suite: sr.suite,
          classname: sr.classname,
          name: sr.name,
          status: sr.status,
          durationMs: sr.durationMs,
          failureMessage: sr.failureMessage ?? null
        }))).onConflictDoNothing()
      }
    }
    console.log(`✓ ${DEMO_RUNS.length} runs seeded with endpoints + issues + scenario runs`)

    console.log('⏳ seeding gap suggestions…')
    let suggestionCount = 0
    for (const target of targetRows) {
      const key = `${target.verb} ${target.path}`
      const samples = GAP_SAMPLES[key]
      if (!samples) continue
      await tx.insert(gapSuggestions).values(samples.map(s => ({
        projectId: project.id,
        targetId: target.id,
        title: s.title,
        rationale: s.rationale,
        severity: s.severity,
        steps: s.steps,
        endpointHash: `demo-${target.id.slice(0, 8)}`,
        model: 'demo-seed'
      }))).onConflictDoNothing()
      suggestionCount += samples.length
    }
    console.log(`✓ ${suggestionCount} gap suggestions`)

    console.log(`\n✅ demo project ready: open /coverage and /dashboard with project slug "${PROJECT_SLUG}"`)
  })
}

// Allow running directly: tsx src/db/seed.ts
if (process.argv[1]?.endsWith('seed.ts') || process.argv[1]?.endsWith('seed.js')) {
  seed().then(() => pool.end()).catch(err => {
    console.error(err)
    process.exit(1)
  })
}

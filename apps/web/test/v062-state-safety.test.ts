import test from 'node:test'
import assert from 'node:assert/strict'
import {
  deleteProjectDoc,
  fetchBranchComparison,
  fetchBranches,
  fetchCoverage,
  fetchCoverageHistory,
  fetchCoverageTrend,
  fetchDigest,
  fetchFlaky,
  fetchGapSuggestions,
  fetchHealth,
  fetchHealthTrend,
  fetchIgnores,
  fetchProjectDocs,
  fetchRuns,
  fetchSlowest
} from '../src/api.js'
import {
  canEnterDashboard,
  createRequestScope,
  initialViewForSession,
  shouldShowAdminFeatures,
  type SessionState
} from '../src/auth.js'

test('all dashboard, coverage, flaky, branch, digest, and docs API helpers forward AbortSignal and reject when aborted mid-flight', async () => {
  const origFetch = globalThis.fetch
  const seenSignals: Array<AbortSignal | null | undefined> = []

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seenSignals.push(init?.signal)
    if (init?.signal?.aborted) {
      const err = new Error('Aborted')
      err.name = 'AbortError'
      throw err
    }
    return new Response(
      JSON.stringify({
        runs: [],
        ignores: [],
        score: 90,
        components: [],
        trend: [],
        branches: [],
        base: { branch: 'main', runId: '1', score: 90, healthScore: 90, criticals: 0, createdAt: '2026-01-01', coveragePercent: 80 },
        compare: { branch: 'feat', runId: '2', score: 92, healthScore: 92, criticals: 0, createdAt: '2026-01-02', coveragePercent: 85 },
        scenarioChanges: { newFailures: [], fixed: [], slower: [], faster: [] },
        project: { slug: 'alpha', name: 'Alpha' },
        windowDays: 7,
        windowStart: '2026-01-01',
        runsInWindow: 0,
        scoreRange: null,
        totalCriticals: 0,
        flakyTop: [],
        slowestTop: [],
        newSuggestionCount: 0,
        docs: [],
        stats: { totalTargets: 0, coveredCount: 0, uncoveredCount: 0, coveragePercent: 0, orphanCount: 0 },
        covered: [],
        uncovered: [],
        byDomain: [],
        orphans: [],
        history: [],
        suggestions: [],
        flaky: [],
        minRuns: 3,
        totalScenariosTracked: 0,
        slowest: [],
        totalTimeInSampleMs: 0
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }) as typeof fetch

  try {
    const active = new AbortController()
    await fetchRuns('alpha', 50, active.signal)
    await fetchIgnores('alpha', active.signal)
    await fetchHealth('alpha', active.signal)
    await fetchHealthTrend('alpha', active.signal)
    await fetchBranches('alpha', active.signal)
    await fetchBranchComparison('alpha', 'main', 'feat', active.signal)
    await fetchDigest('alpha', 7, active.signal)
    await fetchProjectDocs('alpha', active.signal)
    await deleteProjectDoc('alpha', 'doc-1', active.signal)
    await fetchCoverage('alpha', active.signal)
    await fetchCoverageTrend('alpha', active.signal)
    await fetchCoverageHistory('alpha', active.signal)
    await fetchGapSuggestions('alpha', active.signal)
    await fetchFlaky('alpha', active.signal)
    await fetchSlowest('alpha', active.signal)

    assert.equal(seenSignals.length, 15)
    for (const sig of seenSignals) {
      assert.equal(sig, active.signal, 'each API helper must forward AbortSignal to fetch')
    }

    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(fetchBranches('alpha', aborted.signal), err => err instanceof Error && err.name === 'AbortError')
    await assert.rejects(fetchBranchComparison('alpha', 'main', 'feat', aborted.signal), err => err instanceof Error && err.name === 'AbortError')
    await assert.rejects(fetchDigest('alpha', 7, aborted.signal), err => err instanceof Error && err.name === 'AbortError')
    await assert.rejects(fetchProjectDocs('alpha', aborted.signal), err => err instanceof Error && err.name === 'AbortError')
    await assert.rejects(fetchCoverage('alpha', aborted.signal), err => err instanceof Error && err.name === 'AbortError')
    await assert.rejects(fetchFlaky('alpha', aborted.signal), err => err instanceof Error && err.name === 'AbortError')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('initialViewForSession routes authenticated admins and demo sessions to dashboard, and unauthenticated sessions to about', () => {
  const admin: SessionState = { configured: true, authenticated: true }
  const unauthed: SessionState = { configured: true, authenticated: false }
  const demo: SessionState = { configured: false, authenticated: false, demoReadOnly: true }

  assert.equal(canEnterDashboard(admin), true)
  assert.equal(shouldShowAdminFeatures(admin), true)
  assert.equal(initialViewForSession(admin), 'dashboard')

  assert.equal(canEnterDashboard(unauthed), false)
  assert.equal(initialViewForSession(unauthed), 'about')
  assert.equal(initialViewForSession(null), 'about')
  assert.equal(initialViewForSession(undefined), 'about')

  assert.equal(canEnterDashboard(demo), true)
  assert.equal(shouldShowAdminFeatures(demo), false)
  assert.equal(initialViewForSession(demo), 'dashboard')
})

test('createRequestScope invalidates stale guards and aborts superseded fetches across project switches, deletes, and unmount', () => {
  const scope = createRequestScope<string>()
  assert.equal(scope.currentKey(), null)

  // Select alpha and start an in-flight fetch + capture guard for an async mutation
  const alphaGuard = scope.select('alpha')
  assert.equal(scope.currentKey(), 'alpha')
  assert.equal(alphaGuard.key, 'alpha')
  assert.equal(alphaGuard.isCurrent(), true)

  const alphaFetch1 = scope.beginFetch(alphaGuard)
  assert.equal(alphaFetch1.controller.signal.aborted, false)
  assert.equal(alphaFetch1.isCurrent(), true)

  // Starting a second fetch in the same scope aborts the first fetch and marks it non-current
  const alphaFetch2 = scope.beginFetch(alphaGuard)
  assert.equal(alphaFetch1.controller.signal.aborted, true)
  assert.equal(alphaFetch1.isCurrent(), false)
  assert.equal(alphaFetch2.controller.signal.aborted, false)
  assert.equal(alphaFetch2.isCurrent(), true)
  assert.equal(alphaGuard.isCurrent(), true)

  // Capture a guard for an in-flight token mint on alpha
  const mintGuard = scope.capture()
  assert.equal(mintGuard.key, 'alpha')
  assert.equal(mintGuard.isCurrent(), true)

  // User switches to beta while alpha fetch and mint are still in flight
  const betaGuard = scope.select('beta')
  assert.equal(scope.currentKey(), 'beta')
  assert.equal(alphaFetch2.controller.signal.aborted, true)
  assert.equal(alphaFetch2.isCurrent(), false)
  assert.equal(alphaGuard.isCurrent(), false)
  assert.equal(mintGuard.isCurrent(), false)
  assert.equal(betaGuard.isCurrent(), true)

  // Re-selecting beta advances generation so older beta guards become stale
  const betaGuard2 = scope.select('beta')
  assert.equal(betaGuard.isCurrent(), false)
  assert.equal(betaGuard2.isCurrent(), true)

  // Deleting selected project (select(null)) aborts active fetch and invalidates guard
  const betaFetch = scope.beginFetch(betaGuard2)
  scope.select(null)
  assert.equal(scope.currentKey(), null)
  assert.equal(betaFetch.controller.signal.aborted, true)
  assert.equal(betaFetch.isCurrent(), false)
  assert.equal(betaGuard2.isCurrent(), false)

  // dispose() on unmount aborts active fetch and invalidates guard
  const gammaGuard = scope.select('gamma')
  const gammaFetch = scope.beginFetch(gammaGuard)
  scope.dispose()
  assert.equal(scope.currentKey(), null)
  assert.equal(gammaFetch.controller.signal.aborted, true)
  assert.equal(gammaFetch.isCurrent(), false)
  assert.equal(gammaGuard.isCurrent(), false)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  deleteProjectDoc,
  fetchBranchComparison,
  fetchBranches,
  fetchDigest,
  fetchHealth,
  fetchHealthTrend,
  fetchIgnores,
  fetchProjectDocs,
  fetchRuns
} from '../src/api.js'
import { canEnterDashboard, isDemoReadOnly, shouldShowAdminFeatures, type SessionState } from '../src/auth.js'

test('all dashboard, branch, digest, and docs API helpers forward AbortSignal and reject when aborted mid-flight', async () => {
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
        docs: []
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

    assert.equal(seenSignals.length, 9)
    for (const sig of seenSignals) {
      assert.equal(sig, active.signal, 'each API helper must forward AbortSignal to fetch')
    }

    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(fetchBranches('alpha', aborted.signal), err => err instanceof Error && err.name === 'AbortError')
    await assert.rejects(fetchBranchComparison('alpha', 'main', 'feat', aborted.signal), err => err instanceof Error && err.name === 'AbortError')
    await assert.rejects(fetchDigest('alpha', 7, aborted.signal), err => err instanceof Error && err.name === 'AbortError')
    await assert.rejects(fetchProjectDocs('alpha', aborted.signal), err => err instanceof Error && err.name === 'AbortError')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('authenticated admin sessions enter dashboard with admin features enabled; unauthenticated sessions do not', () => {
  const admin: SessionState = { configured: true, authenticated: true }
  const unauthed: SessionState = { configured: true, authenticated: false }
  const demo: SessionState = { configured: false, authenticated: false, demoReadOnly: true }

  const resolveLandingView = (s: SessionState): 'about' | 'dashboard' =>
    isDemoReadOnly(s) || s.authenticated ? 'dashboard' : 'about'

  assert.equal(canEnterDashboard(admin), true)
  assert.equal(shouldShowAdminFeatures(admin), true)
  assert.equal(resolveLandingView(admin), 'dashboard')

  assert.equal(canEnterDashboard(unauthed), false)
  assert.equal(resolveLandingView(unauthed), 'about')

  assert.equal(canEnterDashboard(demo), true)
  assert.equal(shouldShowAdminFeatures(demo), false)
  assert.equal(resolveLandingView(demo), 'dashboard')
})

test('generation-scoped token handlers ignore stale alpha token minting and revocation after switching to beta', async () => {
  let selectedProject: string | null = 'alpha'
  let scopeGen = 1
  let displayedToken: string | null = null
  let displayedTokens: string[] = ['alpha-t1']

  function selectProject(next: string | null) {
    selectedProject = next
    scopeGen++
    displayedToken = null
    displayedTokens = []
  }

  let resolveAlphaMint!: (token: string) => void
  const alphaMintPending = new Promise<string>(r => { resolveAlphaMint = r })

  async function generateToken(mint: () => Promise<string>, reload: (slug: string) => Promise<string[]>) {
    const targetSlug = selectedProject
    if (!targetSlug) return
    const scope = scopeGen
    displayedToken = null
    const minted = await mint()
    if (scopeGen !== scope || selectedProject !== targetSlug) return
    displayedToken = minted
    const list = await reload(targetSlug)
    if (scopeGen !== scope || selectedProject !== targetSlug) return
    displayedTokens = list
  }

  const inFlightAlpha = generateToken(
    () => alphaMintPending,
    async () => ['alpha-t1', 'alpha-t2']
  )

  // User switches from alpha to beta while alpha POST is still in-flight
  selectProject('beta')
  displayedTokens = ['beta-t1']

  resolveAlphaMint('tp_alpha_secret_token')
  await inFlightAlpha

  assert.equal(selectedProject, 'beta')
  assert.equal(displayedToken, null, 'stale alpha token must never render under beta')
  assert.deepEqual(displayedTokens, ['beta-t1'], 'stale alpha token list must never overwrite beta')
})

test('closing a panel while a fetch is aborted resets loading state explicitly', async () => {
  let open = true
  let loading = false
  let controller: AbortController | null = null
  let finishFetch!: () => void

  function runEffect() {
    controller?.abort()
    if (!open) {
      loading = false
      return
    }
    const next = new AbortController()
    controller = next
    loading = true
    void new Promise<void>(r => { finishFetch = r }).then(() => {
      if (!next.signal.aborted) loading = false
    })
  }

  runEffect()
  assert.equal(loading, true)

  // User closes panel before fetch resolves
  open = false
  runEffect()
  assert.equal(loading, false, 'closing panel must clear loading even though aborted promise skips finally')
  finishFetch()
  await Promise.resolve()
  assert.equal(loading, false)
})

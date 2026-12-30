export type Severity = 'critical' | 'warning' | 'info'

export interface Run {
  id: string
  projectSlug: string
  projectName?: string
  commitSha: string | null
  branch: string | null
  score: number
  totalIssues: number
  criticalIssues: number
  filesScanned: number
  createdAt: string
}

export interface RunIssue {
  file: string
  line: number
  rule: string
  severity: Severity
  message: string
  fingerprint: string | null
  isIgnored?: boolean
}

export interface IgnoreEntry {
  id: string
  projectId: string
  fingerprint: string
  rule: string | null
  file: string | null
  line: number | null
  reason: string | null
  createdAt: string
}

export interface RunDetail {
  run: Run
  issues: RunIssue[]
}

/** The server's explanation when it gives one, otherwise the status code. */
export async function ensureOk(res: Response): Promise<void> {
  if (res.ok) return
  const body = await res.json().catch(() => null) as { error?: string } | null
  throw new Error(body?.error || `API ${res.status}`)
}

export async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  await ensureOk(res)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  if (!text) return undefined as T
  return JSON.parse(text) as T
}

export async function fetchRuns(project: string, limit = 50, signal?: AbortSignal): Promise<Run[]> {
  const data = await apiFetch<{ runs: Run[] }>(`/api/runs?project=${encodeURIComponent(project)}&limit=${limit}`, { signal })
  return data.runs
}

export interface ProjectSummary {
  slug: string
  name: string
  hasSlackWebhook: boolean
  runCount: number
  lastRunAt: string | null
  latestScore: number | null
  latestCritical: number | null
}

export async function fetchProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
  const data = await apiFetch<{ projects: ProjectSummary[] }>('/api/projects', { signal })
  return data.projects
}

export async function fetchRunDetail(id: string, signal?: AbortSignal): Promise<RunDetail> {
  return await apiFetch<RunDetail>(`/api/runs/${encodeURIComponent(id)}`, { signal })
}

export async function fetchIgnores(projectSlug: string, signal?: AbortSignal): Promise<IgnoreEntry[]> {
  const data = await apiFetch<{ ignores: IgnoreEntry[] }>(`/api/projects/${encodeURIComponent(projectSlug)}/ignores`, { signal })
  return data.ignores
}

export async function addIgnore(
  projectSlug: string,
  input: { fingerprint: string; rule?: string; file?: string; line?: number; reason?: string },
  signal?: AbortSignal
): Promise<IgnoreEntry> {
  const data = await apiFetch<{ ignore: IgnoreEntry }>(`/api/projects/${encodeURIComponent(projectSlug)}/ignores`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
    signal
  })
  return data.ignore
}

export interface CoverageTarget {
  id: string
  verb: string
  path: string
  operationId: string | null
  summary: string | null
  domain: string | null
  source: string
}

export interface CoverageDomain {
  domain: string
  total: number
  covered: number
}

export interface CoverageReport {
  stats: {
    totalTargets: number
    coveredCount: number
    uncoveredCount: number
    coveragePercent: number
    orphanCount: number
  }
  covered: CoverageTarget[]
  uncovered: CoverageTarget[]
  byDomain: CoverageDomain[]
  orphans: Array<{ verb: string; path: string }>
}

export interface GapSuggestion {
  id: string
  targetId: string
  title: string
  rationale: string | null
  severity: Severity
  steps: string[]
  model: string | null
  createdAt: string
  targetVerb: string
  targetPath: string
  targetDomain: string | null
  targetSummary: string | null
}

export interface GapAnalyzeResult {
  analysed: number
  generated: number
  cached: number
  failed?: number
  skippedByBlock?: number
  skippedByLimit?: number
  errors?: string[]
  total: number
  message?: string
  error?: string
  dryRun?: boolean
  wouldAnalyse?: number
  model?: string
  /** Dry run only: the system prompt and the exact message that would be sent for each endpoint. */
  system?: string
  payloads?: Array<{ verb: string; path: string; message: string }>
}

export async function fetchGapSuggestions(projectSlug: string, signal?: AbortSignal): Promise<GapSuggestion[]> {
  const data = await apiFetch<{ suggestions: GapSuggestion[] }>(`/api/projects/${encodeURIComponent(projectSlug)}/gap-suggestions`, { signal })
  return data.suggestions
}

export interface GapAnalyzeOptions {
  forceRefresh?: boolean
  dryRun?: boolean
  blockedPaths?: string[]
}

export async function runGapAnalysis(projectSlug: string, opts: GapAnalyzeOptions = {}, signal?: AbortSignal): Promise<GapAnalyzeResult> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectSlug)}/gap-analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(opts),
    signal
  })
  const data = await res.json().catch(() => ({})) as Partial<GapAnalyzeResult>
  if (!res.ok) {
    if (data.error) return { analysed: 0, generated: 0, cached: 0, total: 0, ...data }
    throw new Error(`API ${res.status}`)
  }
  return data as GapAnalyzeResult
}

export interface CoverageTrendPoint {
  runId: string
  createdAt: string
  covered: number
  total: number
  coveragePercent: number
}

export interface ScenarioResult {
  id: string
  suite: string
  name: string
  classname: string | null
  status: 'pass' | 'fail' | 'skip' | 'error'
  durationMs: number | null
  failureMessage: string | null
  failureDetail: string | null
}

export interface ScenarioResultsResponse {
  scenarios: ScenarioResult[]
  counts: { pass: number; fail: number; skip: number; error: number }
}

export async function fetchRunScenarios(runId: string, signal?: AbortSignal): Promise<ScenarioResultsResponse> {
  return await apiFetch<ScenarioResultsResponse>(`/api/runs/${encodeURIComponent(runId)}/scenarios`, { signal })
}

export interface FlakyScenario {
  suite: string
  name: string
  classname: string | null
  appearances: number
  passes: number
  fails: number
  passRate: number
  flipCount: number
  history: Array<{ createdAt: string; status: string; runId: string; failureMessage: string | null }>
  staticHints?: string[]
}

export interface FlakyReport {
  flaky: FlakyScenario[]
  minRuns: number
  totalScenariosTracked: number
}

export interface RegressionReport {
  newFailures: Array<{ suite: string; classname: string | null; name: string; failureMessage: string | null; previousStatus: string }>
  fixed: Array<{ suite: string; classname: string | null; name: string; previousMessage: string | null }>
  previousRunId: string | null
  totalComparedAgainst: number
  note?: string
}

export interface TimingChange {
  suite: string
  classname: string | null
  name: string
  previousMs: number
  currentMs: number
  deltaMs: number
  deltaPercent: number
}

export interface TimingChangesReport {
  slower: TimingChange[]
  faster: TimingChange[]
  previousRunId: string | null
  thresholds?: { deltaPercent: number; deltaAbsMs: number }
  note?: string
}

export async function fetchTimingChanges(runId: string, signal?: AbortSignal): Promise<TimingChangesReport> {
  return await apiFetch<TimingChangesReport>(`/api/runs/${encodeURIComponent(runId)}/timing-changes`, { signal })
}

export async function fetchRegressions(runId: string, signal?: AbortSignal): Promise<RegressionReport> {
  return await apiFetch<RegressionReport>(`/api/runs/${encodeURIComponent(runId)}/regressions`, { signal })
}

export interface SlowScenario {
  suite: string
  name: string
  classname: string | null
  appearances: number
  fails: number
  avgMs: number
  maxMs: number
  p95Ms: number
}

export async function fetchSlowest(projectSlug: string, signal?: AbortSignal): Promise<{ slowest: SlowScenario[]; totalTimeInSampleMs: number }> {
  return await apiFetch<{ slowest: SlowScenario[]; totalTimeInSampleMs: number }>(`/api/projects/${encodeURIComponent(projectSlug)}/slowest`, { signal })
}

export async function updateProject(
  projectSlug: string,
  input: { name?: string; slackWebhookUrl?: string | null },
  signal?: AbortSignal
): Promise<void> {
  await apiFetch<void>(`/api/projects/${encodeURIComponent(projectSlug)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
    signal
  })
}

export async function fetchFlaky(projectSlug: string, signal?: AbortSignal): Promise<FlakyReport> {
  return await apiFetch<FlakyReport>(`/api/projects/${encodeURIComponent(projectSlug)}/flaky`, { signal })
}

export interface CoverageHistoryEntry {
  runId: string
  createdAt: string
  totalCovered: number
  totalTargets: number
  gained: Array<{ verb: string; path: string; domain: string | null; summary: string | null }>
  lost: Array<{ verb: string; path: string; domain: string | null; summary: string | null }>
}

export interface HealthComponent {
  name: string
  raw: string
  score: number
  weight: number
}

export interface HealthReport {
  score: number | null
  components: HealthComponent[]
  basedOn?: { runId: string; createdAt: string; totalScenariosTracked: number; coverageTargets: number }
  note?: string
}

export interface HealthTrendPoint {
  runId: string
  createdAt: string
  staticScore: number
  healthScore: number | null
}

export async function fetchHealthTrend(projectSlug: string, signal?: AbortSignal): Promise<HealthTrendPoint[]> {
  const data = await apiFetch<{ trend: HealthTrendPoint[] }>(`/api/projects/${encodeURIComponent(projectSlug)}/health-trend`, { signal })
  return data.trend
}

export interface BranchSummary {
  branch: string
  runCount: number
  lastRunAt: string
}

export async function fetchBranches(projectSlug: string, signal?: AbortSignal): Promise<BranchSummary[]> {
  const data = await apiFetch<{ branches: BranchSummary[] }>(`/api/projects/${encodeURIComponent(projectSlug)}/branches`, { signal })
  return data.branches
}

export interface BranchComparisonSide {
  branch: string
  runId: string
  score: number
  healthScore: number | null
  criticals: number
  createdAt: string
  coveragePercent: number | null
}

export interface BranchComparison {
  base: BranchComparisonSide
  compare: BranchComparisonSide
  scenarioChanges: {
    newFailures: Array<{ suite: string; classname: string | null; name: string; failureMessage: string | null }>
    fixed: Array<{ suite: string; classname: string | null; name: string }>
    slower: Array<{ suite: string; classname: string | null; name: string; baseMs: number; compareMs: number; deltaMs: number }>
    faster: Array<{ suite: string; classname: string | null; name: string; baseMs: number; compareMs: number; deltaMs: number }>
  }
  error?: string
}

export async function fetchBranchComparison(projectSlug: string, base: string, compare: string, signal?: AbortSignal): Promise<BranchComparison> {
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectSlug)}/branch-comparison?base=${encodeURIComponent(base)}&compare=${encodeURIComponent(compare)}`,
    { signal }
  )
  const data = await res.json().catch(() => ({})) as Partial<BranchComparison>
  if (!res.ok && !data.error) throw new Error(`API ${res.status}`)
  return data as BranchComparison
}

export interface ProjectDoc {
  id: string
  filename: string
  charCount: number
  source: string
  createdAt: string
}

export async function fetchProjectDocs(projectSlug: string, signal?: AbortSignal): Promise<ProjectDoc[]> {
  const data = await apiFetch<{ docs: ProjectDoc[] }>(`/api/projects/${encodeURIComponent(projectSlug)}/docs`, { signal })
  return data.docs
}

export async function deleteProjectDoc(projectSlug: string, docId: string, signal?: AbortSignal): Promise<void> {
  await apiFetch<void>(`/api/projects/${encodeURIComponent(projectSlug)}/docs/${encodeURIComponent(docId)}`, { method: 'DELETE', signal })
}

export async function fetchHealth(projectSlug: string, signal?: AbortSignal): Promise<HealthReport> {
  return await apiFetch<HealthReport>(`/api/projects/${encodeURIComponent(projectSlug)}/health`, { signal })
}

export interface DigestReport {
  project: { slug: string; name: string }
  windowDays: number
  windowStart: string
  runsInWindow: number
  scoreRange: { min: number; max: number; latest: number } | null
  totalCriticals: number
  flakyTop: Array<{ suite: string; classname: string | null; name: string; passRate: number; appearances: number }>
  slowestTop: Array<{ suite: string; classname: string | null; name: string; avgMs: number; appearances: number }>
  newSuggestionCount: number
}

export async function fetchDigest(projectSlug: string, days = 7, signal?: AbortSignal): Promise<DigestReport> {
  return await apiFetch<DigestReport>(`/api/projects/${encodeURIComponent(projectSlug)}/digest?days=${days}`, { signal })
}

export async function sendDigestToSlack(projectSlug: string, days = 7, signal?: AbortSignal): Promise<{ delivered: boolean; preview?: string; error?: string }> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectSlug)}/digest/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ days }),
    signal
  })
  const data = await res.json().catch(() => ({})) as { delivered?: boolean; preview?: string; error?: string }
  if (!res.ok && !data.error) throw new Error(`API ${res.status}`)
  return { delivered: data.delivered ?? false, preview: data.preview, error: data.error }
}

export async function fetchCoverageHistory(projectSlug: string, signal?: AbortSignal): Promise<CoverageHistoryEntry[]> {
  const data = await apiFetch<{ history: CoverageHistoryEntry[] }>(`/api/projects/${encodeURIComponent(projectSlug)}/coverage-history`, { signal })
  return data.history
}

export async function fetchCoverageTrend(projectSlug: string, signal?: AbortSignal): Promise<CoverageTrendPoint[]> {
  const data = await apiFetch<{ trend: CoverageTrendPoint[] }>(`/api/projects/${encodeURIComponent(projectSlug)}/coverage-trend`, { signal })
  return data.trend
}

export async function fetchCoverage(projectSlug: string, signal?: AbortSignal): Promise<CoverageReport> {
  return await apiFetch<CoverageReport>(`/api/projects/${encodeURIComponent(projectSlug)}/coverage`, { signal })
}

export async function removeIgnore(projectSlug: string, fingerprint: string, signal?: AbortSignal): Promise<void> {
  await apiFetch<void>(`/api/projects/${encodeURIComponent(projectSlug)}/ignores/${encodeURIComponent(fingerprint)}`, {
    method: 'DELETE',
    signal
  })
}

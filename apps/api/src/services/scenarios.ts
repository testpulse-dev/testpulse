import { and, desc, eq, sql, type SQL } from 'drizzle-orm'
import { db } from '../db/index.js'
import { runs, scenarioRuns } from '../db/schema.js'
import { chunked } from '../db/chunks.js'
import { historyRunLimit } from '../db/history.js'

export const TIMING_DELTA_PERCENT_THRESHOLD = 30
export const TIMING_DELTA_ABS_MS_THRESHOLD = 250

export interface ScenarioIdentity {
  suite: string
  classname: string | null
  name: string
}

export interface ScenarioStatusRow extends ScenarioIdentity {
  status: string
  failureMessage: string | null
}

export interface ScenarioTimingRow extends ScenarioIdentity {
  durationMs: number | null
}

export type FlakyAggregateRow = {
  suite: string
  name: string
  classname: string | null
  appearances: number
  passes: number
  fails: number
  pass_rate: number
  flip_count: number
  total_scenarios_tracked: number
}

export type SlowestAggregateRow = {
  suite: string
  name: string
  classname: string | null
  appearances: number
  fails: number
  avg_ms: number
  max_ms: number
  p95_ms: number
}

export function scenarioKey(s: ScenarioIdentity): string {
  return `${s.suite}::${s.classname ?? ''}::${s.name}`
}

export function isFailureStatus(status: string): boolean {
  return status === 'fail' || status === 'error'
}

/** Consistent timing delta calculation using rounded integer percentage. */
export function computeTimingDelta(
  previousMs: number,
  currentMs: number
): { deltaMs: number; deltaPercent: number } | null {
  if (previousMs <= 0) return null
  const deltaMs = currentMs - previousMs
  const deltaPercent = Math.round((deltaMs / previousMs) * 100)
  return { deltaMs, deltaPercent }
}

/**
 * Collapses duplicate intra-run rows sharing the same `(suite, classname, name)` (e.g. JUnit retries or Karate
 * Scenario Outlines) deterministically: any fail/error wins over pass, and pass wins over skip.
 */
function collapseRunScenarioStatuses<T extends ScenarioStatusRow>(rows: T[]): Map<string, T> {
  const byKey = new Map<string, T>()
  for (const row of rows) {
    const key = scenarioKey(row)
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, row)
      continue
    }
    const rowFail = isFailureStatus(row.status)
    const existingFail = isFailureStatus(existing.status)
    if (rowFail && !existingFail) {
      byKey.set(key, row)
    } else if (rowFail && existingFail && !existing.failureMessage && row.failureMessage) {
      byKey.set(key, row)
    } else if (!existingFail && row.status === 'pass' && existing.status === 'skip') {
      byKey.set(key, row)
    }
  }
  return byKey
}

/** Shared status regression/fix diff across health, webhooks, regressions, and branch comparison. */
export function diffScenarioStatuses<T extends ScenarioStatusRow>(previous: T[], current: T[]) {
  const prevByKey = collapseRunScenarioStatuses(previous)
  const currByKey = collapseRunScenarioStatuses(current)

  const newFailures: Array<{
    suite: string
    classname: string | null
    name: string
    failureMessage: string | null
    previousStatus: string | 'missing'
  }> = []
  const fixed: Array<{
    suite: string
    classname: string | null
    name: string
    previousMessage: string | null
  }> = []

  for (const [key, c] of currByKey) {
    const prev = prevByKey.get(key)
    const isCurrentFail = isFailureStatus(c.status)
    const prevStatus = prev?.status ?? 'missing'
    const wasPrevFail = !!prev && isFailureStatus(prev.status)

    if (isCurrentFail && !wasPrevFail) {
      newFailures.push({
        suite: c.suite,
        classname: c.classname,
        name: c.name,
        failureMessage: c.failureMessage,
        previousStatus: prevStatus
      })
    }
    if (!isCurrentFail && c.status !== 'skip' && wasPrevFail) {
      fixed.push({
        suite: c.suite,
        classname: c.classname,
        name: c.name,
        previousMessage: prev.failureMessage
      })
    }
  }

  return { newFailures, fixed }
}

/** Shared timing delta diff using identical rounding and thresholds for all comparison views. */
export function diffScenarioTimings<T extends ScenarioTimingRow>(previous: T[], current: T[]) {
  const collapseTimings = (rows: T[]) => {
    const byKey = new Map<string, T>()
    for (const r of rows) {
      if (r.durationMs === null || r.durationMs === undefined) continue
      const key = scenarioKey(r)
      const existing = byKey.get(key)
      if (!existing || existing.durationMs === null || existing.durationMs === undefined || r.durationMs > existing.durationMs) {
        byKey.set(key, r)
      }
    }
    return byKey
  }
  const prevByKey = collapseTimings(previous)
  const currByKey = collapseTimings(current)

  const slower: Array<{
    suite: string
    classname: string | null
    name: string
    previousMs: number
    currentMs: number
    deltaMs: number
    deltaPercent: number
  }> = []
  const faster: typeof slower = []

  for (const [key, c] of currByKey) {
    if (c.durationMs === null || c.durationMs === undefined) continue
    const prev = prevByKey.get(key)
    if (!prev || prev.durationMs === null || prev.durationMs === undefined) continue

    const delta = computeTimingDelta(prev.durationMs, c.durationMs)
    if (!delta) continue
    if (Math.abs(delta.deltaMs) < TIMING_DELTA_ABS_MS_THRESHOLD) continue
    if (Math.abs(delta.deltaPercent) < TIMING_DELTA_PERCENT_THRESHOLD) continue

    const entry = {
      suite: c.suite,
      classname: c.classname,
      name: c.name,
      previousMs: prev.durationMs,
      currentMs: c.durationMs,
      deltaMs: delta.deltaMs,
      deltaPercent: delta.deltaPercent
    }
    if (delta.deltaMs > 0) slower.push(entry)
    else faster.push(entry)
  }

  slower.sort((a, b) => b.deltaMs - a.deltaMs)
  faster.sort((a, b) => a.deltaMs - b.deltaMs)
  return { slower, faster }
}

/**
 * Finds the most recent prior run with scenario results using exact Postgres `(created_at, id)`
 * row-value comparison so sub-millisecond timestamps are never truncated by JS Date.
 */
export function buildPreviousScenarioRunQuery(projectId: string, runId: string) {
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(and(
      eq(runs.projectId, projectId),
      sql`(${runs.createdAt}, ${runs.id}) < (SELECT ref_run.created_at, ref_run.id FROM runs ref_run WHERE ref_run.id = ${runId})`,
      sql`EXISTS (SELECT 1 FROM ${scenarioRuns} WHERE ${scenarioRuns.runId} = ${runs.id})`
    ))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(1)
}

export async function findPreviousScenarios(projectId: string, runId: string) {
  const [prevRun] = await buildPreviousScenarioRunQuery(projectId, runId)
  if (!prevRun) return null
  const rows = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, prevRun.id))
  return { runId: prevRun.id, scenarios: rows }
}

/** SQL aggregation for slowest scenarios using Postgres PERCENTILE_DISC(0.95). */
export function buildSlowestQuery(
  projectId: string,
  limit: number,
  offset = 0,
  maxRuns = historyRunLimit()
) {
  return sql`
    WITH recent_runs AS (
      SELECT r.id
      FROM runs r
      WHERE r.project_id = ${projectId}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${maxRuns}
    )
    SELECT
      sr.suite,
      sr.name,
      MIN(sr.classname) AS classname,
      count(*)::int AS appearances,
      count(*) FILTER (WHERE sr.status IN ('fail', 'error'))::int AS fails,
      ROUND(AVG(sr.duration_ms))::int AS avg_ms,
      MAX(sr.duration_ms)::int AS max_ms,
      PERCENTILE_DISC(0.95) WITHIN GROUP (ORDER BY sr.duration_ms)::int AS p95_ms
    FROM scenario_runs sr
    INNER JOIN recent_runs rr ON rr.id = sr.run_id
    WHERE sr.duration_ms IS NOT NULL
    GROUP BY sr.suite, COALESCE(sr.classname, ''), sr.name
    ORDER BY avg_ms DESC, sr.suite ASC, sr.name ASC
    LIMIT ${limit} OFFSET ${offset}
  `
}

export interface PerRunCteOptions {
  maxRuns?: number
  /** Optional extra SQL predicate appended to the `recent_runs` WHERE clause (uses table alias `r`). */
  runFilter?: SQL
  /** Optional extra SQL predicate appended to the `per_run` WHERE clause (uses table alias `raw`). */
  scenarioFilter?: SQL
  /** Include aggregated `failure_message` (only needed when loading failure details for history). */
  includeFailureMessage?: boolean
}

/**
 * Shared `recent_runs` + `per_run` CTE fragment collapsing duplicate intra-run rows
 * (JUnit retries / Karate Scenario Outlines) deterministically per `(run_id, suite, classname, name)`:
 * any fail/error wins over pass, and pass wins over skip.
 */
export function perRunScenarioStatusCte(
  projectId: string,
  opts: PerRunCteOptions = {}
): SQL {
  const maxRuns = opts.maxRuns ?? historyRunLimit()
  const runWhere = opts.runFilter
    ? sql`WHERE r.project_id = ${projectId} AND ${opts.runFilter}`
    : sql`WHERE r.project_id = ${projectId}`
  const scenarioWhere = opts.scenarioFilter
    ? sql`WHERE ${opts.scenarioFilter}`
    : sql``
  const failureCol = opts.includeFailureMessage
    ? sql`, MAX(raw.failure_message) FILTER (WHERE raw.status IN ('fail', 'error')) AS failure_message`
    : sql``

  return sql`
    recent_runs AS (
      SELECT r.id, r.created_at
      FROM runs r
      ${runWhere}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${maxRuns}
    ),
    per_run AS (
      SELECT
        raw.run_id,
        rr.created_at,
        raw.suite,
        COALESCE(raw.classname, '') AS classname_key,
        MIN(raw.classname) AS classname,
        raw.name,
        MIN(raw.id::text) AS id,
        CASE
          WHEN bool_or(raw.status IN ('fail', 'error')) THEN 'fail'
          WHEN bool_or(raw.status = 'pass') THEN 'pass'
          ELSE 'skip'
        END AS status${failureCol}
      FROM scenario_runs raw
      INNER JOIN recent_runs rr ON rr.id = raw.run_id
      ${scenarioWhere}
      GROUP BY raw.run_id, rr.created_at, raw.suite, COALESCE(raw.classname, ''), raw.name
    )
  `
}

/** SQL aggregation for flaky scenarios collapsing intra-run retries/outlines per run_id before LAG() flips. */
export function buildFlakyAggregateQuery(
  projectId: string,
  minRuns: number,
  limit: number,
  offset = 0,
  maxRuns = historyRunLimit()
) {
  return sql`
    WITH ${perRunScenarioStatusCte(projectId, { maxRuns })},
    stats AS (
      SELECT
        sr.suite,
        sr.classname_key,
        MIN(sr.classname) AS classname,
        sr.name,
        count(*)::int AS appearances,
        count(*) FILTER (WHERE sr.status = 'pass')::int AS passes,
        count(*) FILTER (WHERE sr.status IN ('fail', 'error'))::int AS fails
      FROM per_run sr
      GROUP BY sr.suite, sr.classname_key, sr.name
    ),
    flaky_keys AS (
      SELECT *
      FROM stats
      WHERE appearances >= ${minRuns} AND passes > 0 AND fails > 0
    ),
    seq AS (
      SELECT
        fk.suite,
        fk.classname_key,
        fk.name,
        CASE WHEN sr.status = 'pass' THEN 'pass' ELSE 'fail' END AS norm_status,
        LAG(CASE WHEN sr.status = 'pass' THEN 'pass' ELSE 'fail' END) OVER (
          PARTITION BY fk.suite, fk.classname_key, fk.name
          ORDER BY rr.created_at ASC, rr.id ASC, sr.id ASC
        ) AS prev_status
      FROM per_run sr
      INNER JOIN recent_runs rr ON rr.id = sr.run_id
      INNER JOIN flaky_keys fk
        ON fk.suite = sr.suite
       AND fk.classname_key = sr.classname_key
       AND fk.name = sr.name
      WHERE sr.status <> 'skip'
    ),
    flips AS (
      SELECT
        suite,
        classname_key,
        name,
        count(*) FILTER (WHERE prev_status IS NOT NULL AND prev_status <> norm_status)::int AS flip_count
      FROM seq
      GROUP BY suite, classname_key, name
    )
    SELECT
      fk.suite,
      fk.name,
      fk.classname,
      fk.appearances,
      fk.passes,
      fk.fails,
      ROUND((fk.passes::numeric / (fk.passes + fk.fails)) * 100)::int AS pass_rate,
      COALESCE(fl.flip_count, 0)::int AS flip_count,
      (SELECT count(*)::int FROM stats) AS total_scenarios_tracked
    FROM flaky_keys fk
    LEFT JOIN flips fl ON fl.suite = fk.suite AND fl.classname_key = fk.classname_key AND fl.name = fk.name
    ORDER BY flip_count DESC, pass_rate ASC, fk.suite ASC, fk.name ASC
    LIMIT ${limit} OFFSET ${offset}
  `
}

export function buildTrackedScenarioCountQuery(projectId: string, maxRuns = historyRunLimit()) {
  return sql`
    WITH recent_runs AS (
      SELECT r.id
      FROM runs r
      WHERE r.project_id = ${projectId}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${maxRuns}
    )
    SELECT count(*)::int AS total_scenarios_tracked
    FROM (
      SELECT 1
      FROM scenario_runs sr
      INNER JOIN recent_runs rr ON rr.id = sr.run_id
      GROUP BY sr.suite, COALESCE(sr.classname, ''), sr.name
    ) tracked
  `
}

export function buildFlakyScenarioHistoryQuery(
  projectId: string,
  items: ScenarioIdentity[],
  maxRuns = historyRunLimit()
) {
  const tuples = items.map(item => sql`(${item.suite}, ${item.classname ?? ''}, ${item.name})`)
  return sql`
    WITH ${perRunScenarioStatusCte(projectId, {
      maxRuns,
      scenarioFilter: sql`(raw.suite, COALESCE(raw.classname, ''), raw.name) IN (${sql.join(tuples, sql`, `)})`,
      includeFailureMessage: true
    })}
    SELECT
      sr.suite,
      sr.classname,
      sr.name,
      sr.created_at,
      sr.status,
      sr.run_id,
      sr.failure_message
    FROM per_run sr
    ORDER BY sr.created_at ASC, sr.run_id ASC
  `
}

/** Loads history only for the paginated flaky scenario subset rather than the entire run window. */
export async function loadFlakyScenarioHistory(
  projectId: string,
  items: ScenarioIdentity[],
  maxRuns = historyRunLimit()
): Promise<Map<string, Array<{ createdAt: string; status: string; runId: string; failureMessage: string | null }>>> {
  const historyMap = new Map<string, Array<{ createdAt: string; status: string; runId: string; failureMessage: string | null }>>()
  if (items.length === 0) return historyMap

  for (const batch of chunked(items, 100)) {
    const res = await db.execute<{
      suite: string
      classname: string | null
      name: string
      created_at: Date | string
      status: string
      run_id: string
      failure_message: string | null
    }>(buildFlakyScenarioHistoryQuery(projectId, batch, maxRuns))

    for (const row of res.rows) {
      const key = scenarioKey(row)
      const list = historyMap.get(key) ?? []
      list.push({
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        status: row.status,
        runId: row.run_id,
        failureMessage: row.failure_message
      })
      historyMap.set(key, list)
    }
  }

  return historyMap
}

import { eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/index.js'
import { coverageTargets, runEndpoints, scenarioRuns } from '../db/schema.js'
import { historyRunLimit, recentRunIdsUpTo } from '../db/history.js'
import { indexTargets } from '../path-match.js'
import { diffScenarioStatuses, findPreviousScenarios } from './scenarios.js'

export interface HealthComponent {
  name: string
  raw: string
  score: number
  weight: number
}

/** Counts flaky scenarios in PostgreSQL up to and including `runId` without loading raw scenario rows. */
export function buildFlakyCountQuery(
  projectId: string,
  runId: string,
  minRuns = 3,
  maxRuns = historyRunLimit()
) {
  return sql`
    WITH recent_runs AS (
      SELECT r.id
      FROM runs r
      WHERE r.project_id = ${projectId}
        AND (r.created_at, r.id) <= (SELECT ref_run.created_at, ref_run.id FROM runs ref_run WHERE ref_run.id = ${runId})
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${maxRuns}
    ),
    per_run AS (
      SELECT
        raw.run_id,
        raw.suite,
        COALESCE(raw.classname, '') AS classname_key,
        raw.name,
        CASE
          WHEN bool_or(raw.status IN ('fail', 'error')) THEN 'fail'
          WHEN bool_or(raw.status = 'pass') THEN 'pass'
          ELSE 'skip'
        END AS status
      FROM scenario_runs raw
      INNER JOIN recent_runs rr ON rr.id = raw.run_id
      GROUP BY raw.run_id, raw.suite, COALESCE(raw.classname, ''), raw.name
    ),
    grouped AS (
      SELECT
        sr.suite,
        sr.classname_key,
        sr.name,
        count(*)::int AS appearances,
        count(*) FILTER (WHERE sr.status = 'pass')::int AS passes,
        count(*) FILTER (WHERE sr.status IN ('fail', 'error'))::int AS fails
      FROM per_run sr
      GROUP BY sr.suite, sr.classname_key, sr.name
    )
    SELECT
      count(*) FILTER (WHERE appearances >= ${minRuns} AND passes > 0 AND fails > 0)::int AS flaky_count,
      count(*)::int AS total_scenarios_tracked
    FROM grouped
  `
}

export function scoreHealthComponents(input: {
  staticScore: number
  coveragePercent: number | null
  flakyCount: number
  regressionCount: number
  criticals: number
}): { score: number; components: HealthComponent[] } {
  const coverageScore = input.coveragePercent ?? 0
  const flakyScore = Math.max(0, 100 - input.flakyCount * 8)
  const regressionScore = Math.max(0, 100 - input.regressionCount * 12)
  const criticalScore = Math.max(0, 100 - input.criticals * 10)

  const components: HealthComponent[] = [
    { name: 'Static quality', raw: `${input.staticScore}/100`, score: input.staticScore, weight: 30 },
    { name: 'API coverage', raw: input.coveragePercent === null ? 'no spec' : `${input.coveragePercent}%`, score: coverageScore, weight: input.coveragePercent === null ? 0 : 30 },
    { name: 'Stability (flaky)', raw: `${input.flakyCount} flaky`, score: flakyScore, weight: 15 },
    { name: 'No regressions', raw: `${input.regressionCount} new failure${input.regressionCount === 1 ? '' : 's'}`, score: regressionScore, weight: 10 },
    { name: 'No criticals', raw: `${input.criticals} critical`, score: criticalScore, weight: 10 }
  ]
  const totalWeight = components.reduce((a, c) => a + c.weight, 0)
  const weightedSum = components.reduce((a, c) => a + c.score * c.weight, 0)
  const score = totalWeight > 0 ? Math.round(weightedSum / totalWeight) : 0
  return { score, components }
}

export async function computeHealthForRun(
  projectId: string,
  thisRunId: string,
  _thisRunCreatedAt: Date,
  thisRunScore: number,
  thisRunCriticals: number
): Promise<{
  score: number
  components: HealthComponent[]
  totalScenariosTracked: number
  coverageTargets: number
}> {
  const targets = await db
    .select({ verb: coverageTargets.verb, path: coverageTargets.path })
    .from(coverageTargets)
    .where(eq(coverageTargets.projectId, projectId))

  let coveragePercent: number | null = null
  if (targets.length > 0) {
    const coveredRows = await db
      .selectDistinct({ verb: runEndpoints.verb, path: runEndpoints.path })
      .from(runEndpoints)
      .where(inArray(runEndpoints.runId, recentRunIdsUpTo(projectId, thisRunId)))
    coveragePercent = Math.round((indexTargets(targets).covered(coveredRows).size / targets.length) * 100)
  }

  const flakyRes = await db.execute<{ flaky_count: number; total_scenarios_tracked: number }>(
    buildFlakyCountQuery(projectId, thisRunId)
  )
  const flakyCount = flakyRes.rows[0]?.flaky_count ?? 0
  const totalScenariosTracked = flakyRes.rows[0]?.total_scenarios_tracked ?? 0

  const thisScenarios = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, thisRunId))
  let regressionCount = 0
  if (thisScenarios.length > 0) {
    const prev = await findPreviousScenarios(projectId, thisRunId)
    if (prev) {
      regressionCount = diffScenarioStatuses(prev.scenarios, thisScenarios).newFailures.length
    }
  }

  return {
    ...scoreHealthComponents({
      staticScore: thisRunScore,
      coveragePercent,
      flakyCount,
      regressionCount,
      criticals: thisRunCriticals
    }),
    totalScenariosTracked,
    coverageTargets: targets.length
  }
}

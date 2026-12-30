import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { coverageTargets, runEndpoints, runs } from '../db/schema.js'
import { chunked } from '../db/chunks.js'
import { historyRunLimit, recentRunIds } from '../db/history.js'
import { indexTargets } from '../path-match.js'

export const coverageTargetsSchema = z.object({
  source: z.string().max(100).optional(),
  targets: z.array(z.object({
    verb: z.string().min(1).max(20),
    path: z.string().min(1).max(1000),
    operationId: z.string().max(200).optional(),
    summary: z.string().max(1000).optional(),
    domain: z.string().max(100).optional()
  })).max(10_000)
})

export type CoverageTargetInput = z.infer<typeof coverageTargetsSchema>['targets'][number]

/** Atomically deduplicates, inserts new targets, and reads the updated total within one transaction. */
export async function upsertCoverageTargets(
  projectId: string,
  source: string,
  rawTargets: CoverageTargetInput[]
): Promise<{ inserted: number; total: number }> {
  const seen = new Set<string>()
  const deduped = rawTargets.filter(t => {
    const key = `${t.verb.toUpperCase()} ${t.path}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  return db.transaction(async (tx) => {
    let inserted = 0
    for (const batch of chunked(deduped)) {
      const rows = await tx
        .insert(coverageTargets)
        .values(batch.map(t => ({
          projectId,
          verb: t.verb.toUpperCase(),
          path: t.path,
          operationId: t.operationId,
          summary: t.summary,
          domain: t.domain,
          source
        })))
        .onConflictDoNothing({
          target: [coverageTargets.projectId, coverageTargets.verb, coverageTargets.path]
        })
        .returning({ id: coverageTargets.id })
      inserted += rows.length
    }

    const [{ total }] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(coverageTargets)
      .where(eq(coverageTargets.projectId, projectId))

    return { inserted, total }
  })
}

export function buildCoverageHistoryRunIdsQuery(projectId: string, limit?: number, offset = 0) {
  const maxRuns = historyRunLimit()
  const safeOffset = Math.max(0, offset)
  const boundedLimit = limit === undefined
    ? maxRuns
    : Math.min(Math.max(1, limit), maxRuns + 1)
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(and(
      eq(runs.projectId, projectId),
      sql`EXISTS (SELECT 1 FROM ${runEndpoints} WHERE ${runEndpoints.runId} = ${runs.id})`
    ))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(boundedLimit)
    .offset(safeOffset)
}

async function loadEndpointRowsByRun(
  runIdsSubquery: ReturnType<typeof recentRunIds> | ReturnType<typeof buildCoverageHistoryRunIdsQuery>
) {
  const endpointRows = await db
    .select({
      runId: runEndpoints.runId,
      verb: runEndpoints.verb,
      path: runEndpoints.path,
      createdAt: runs.createdAt
    })
    .from(runEndpoints)
    .innerJoin(runs, eq(runEndpoints.runId, runs.id))
    .where(inArray(runs.id, runIdsSubquery))
    .orderBy(runs.createdAt, runs.id)

  const byRun = new Map<string, { createdAt: string; calls: Array<{ verb: string; path: string }> }>()
  for (const r of endpointRows) {
    const createdAt = r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt)
    const bucket = byRun.get(r.runId) ?? { createdAt, calls: [] }
    bucket.calls.push({ verb: r.verb, path: r.path })
    byRun.set(r.runId, bucket)
  }

  return Array.from(byRun.entries())
    .map(([runId, v]) => ({ runId, ...v }))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
}

export async function getCoverageHistory(projectId: string, limit?: number, offset = 0) {
  const targets = await db
    .select({ verb: coverageTargets.verb, path: coverageTargets.path, domain: coverageTargets.domain, summary: coverageTargets.summary })
    .from(coverageTargets)
    .where(eq(coverageTargets.projectId, projectId))
  if (targets.length === 0) return { history: [], targetCount: 0 }

  const targetIndex = indexTargets(targets)
  const pageLimit = limit === undefined ? undefined : Math.min(Math.max(1, limit), historyRunLimit())
  const runIdsSubquery = pageLimit === undefined
    ? buildCoverageHistoryRunIdsQuery(projectId)
    : buildCoverageHistoryRunIdsQuery(projectId, pageLimit + 1, offset)
  const sortedRuns = await loadEndpointRowsByRun(runIdsSubquery)

  const hasBaselineRun = pageLimit !== undefined && sortedRuns.length > pageLimit
  let prevCovered = hasBaselineRun
    ? targetIndex.covered(sortedRuns[0].calls)
    : new Set<typeof targets[number]>()
  const pageRuns = hasBaselineRun ? sortedRuns.slice(1) : sortedRuns

  const history: Array<{
    runId: string
    createdAt: string
    totalCovered: number
    totalTargets: number
    gained: Array<{ verb: string; path: string; domain: string | null; summary: string | null }>
    lost: Array<{ verb: string; path: string; domain: string | null; summary: string | null }>
  }> = []

  for (const r of pageRuns) {
    const covered = targetIndex.covered(r.calls)
    const gained = [...covered].filter(t => !prevCovered.has(t))
    const lost = [...prevCovered].filter(t => !covered.has(t))
    history.push({
      runId: r.runId,
      createdAt: r.createdAt,
      totalCovered: covered.size,
      totalTargets: targets.length,
      gained,
      lost
    })
    prevCovered = covered
  }

  return { history: history.reverse(), targetCount: targets.length }
}

export async function getCoverageTrend(projectId: string) {
  const targets = await db
    .select({ verb: coverageTargets.verb, path: coverageTargets.path })
    .from(coverageTargets)
    .where(eq(coverageTargets.projectId, projectId))
  if (targets.length === 0) return { trend: [] }

  const targetIndex = indexTargets(targets)
  const sortedRuns = await loadEndpointRowsByRun(recentRunIds(projectId))

  const trend = sortedRuns.map(({ runId, createdAt, calls }) => {
    const coveredCount = targetIndex.covered(calls).size
    return {
      runId,
      createdAt,
      covered: coveredCount,
      total: targets.length,
      coveragePercent: Math.round((coveredCount / targets.length) * 100)
    }
  })

  return { trend }
}

export async function getCoverageReport(projectId: string) {
  const targets = await db
    .select()
    .from(coverageTargets)
    .where(eq(coverageTargets.projectId, projectId))

  const coveredRows = await db
    .selectDistinct({
      verb: runEndpoints.verb,
      path: runEndpoints.path
    })
    .from(runEndpoints)
    .where(inArray(runEndpoints.runId, recentRunIds(projectId)))

  const targetIndex = indexTargets(targets)
  const hit = targetIndex.covered(coveredRows)
  const targetIsCovered = (t: typeof targets[number]) => hit.has(t)

  const covered = targets.filter(targetIsCovered)
  const uncovered = targets.filter(t => !targetIsCovered(t))

  const byDomain = new Map<string, { domain: string; total: number; covered: number }>()
  for (const t of targets) {
    const d = t.domain ?? 'other'
    const bucket = byDomain.get(d) ?? { domain: d, total: 0, covered: 0 }
    bucket.total += 1
    if (targetIsCovered(t)) bucket.covered += 1
    byDomain.set(d, bucket)
  }

  const orphanHits = coveredRows.filter(r => targetIndex.match(r).length === 0)

  return {
    stats: {
      totalTargets: targets.length,
      coveredCount: covered.length,
      uncoveredCount: uncovered.length,
      coveragePercent: targets.length === 0 ? 0 : Math.round((covered.length / targets.length) * 100),
      orphanCount: orphanHits.length
    },
    covered,
    uncovered,
    byDomain: Array.from(byDomain.values()).sort((a, b) => b.total - a.total),
    orphans: orphanHits
  }
}

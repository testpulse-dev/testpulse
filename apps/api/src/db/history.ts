import { and, desc, eq, lt, sql } from 'drizzle-orm'
import { db } from './index.js'
import { runs } from './schema.js'
import { intParam } from '../stats.js'

/** Bounded run window shared by history, health, flaky, slowest, and digest queries. */
export function historyRunLimit(): number {
  return intParam(process.env.HISTORY_RUN_LIMIT, 200, 10, 10_000)
}

/**
 * Ids of a project's most recent runs, as a subquery. History views are computed from this window: loading every
 * run ever pushed made each push slower and heavier than the one before. HISTORY_RUN_LIMIT changes it.
 */
export function recentRunIds(projectId: string, before?: Date) {
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(before ? and(eq(runs.projectId, projectId), lt(runs.createdAt, before)) : eq(runs.projectId, projectId))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(historyRunLimit())
}

/** Ids of a project's most recent runs up to and including `runId` using exact Postgres `(created_at, id)` ordering. */
export function recentRunIdsUpTo(projectId: string, runId: string) {
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(and(
      eq(runs.projectId, projectId),
      sql`(${runs.createdAt}, ${runs.id}) <= (SELECT ref_run.created_at, ref_run.id FROM runs ref_run WHERE ref_run.id = ${runId})`
    ))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(historyRunLimit())
}

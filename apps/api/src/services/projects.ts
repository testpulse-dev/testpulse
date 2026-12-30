import { desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { projects, runs } from '../db/schema.js'

/** Canonical project slug format: lowercase alphanumeric start, up to 100 chars. */
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug)
}

export const projectUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  slackWebhookUrl: z.string().max(2048).nullable().optional()
})

export async function findProjectBySlug(slug: string) {
  const rows = await db.select().from(projects).where(eq(projects.slug, slug))
  return rows[0] ?? null
}

export async function upsertProjectBySlug(slug: string, name?: string) {
  if (!isValidSlug(slug)) {
    throw new Error('invalid project slug')
  }
  const [created] = await db
    .insert(projects)
    .values({ slug, name: name ?? slug })
    .onConflictDoNothing({ target: projects.slug })
    .returning()
  if (created) return created
  const existing = await findProjectBySlug(slug)
  if (!existing) throw new Error(`project ${slug} unavailable`)
  return existing
}

/**
 * Summarizes projects using LEFT JOIN LATERAL instead of array_agg so Postgres reads only the
 * latest run per project via runs_project_created_idx.
 */
export function buildProjectsSummaryQuery(demoSlug?: string, limit = 100, offset = 0) {
  const runStatsSub = db
    .select({
      runCount: sql<number>`count(*)::int`.as('run_count'),
      lastRunAt: sql<string | null>`max(${runs.createdAt})`.as('last_run_at')
    })
    .from(runs)
    .where(eq(runs.projectId, projects.id))
    .as('stats')

  const latestRunSub = db
    .select({
      score: runs.score,
      criticalIssues: runs.criticalIssues
    })
    .from(runs)
    .where(eq(runs.projectId, projects.id))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(1)
    .as('latest')

  return db
    .select({
      slug: projects.slug,
      name: projects.name,
      runCount: sql<number>`COALESCE("stats"."run_count", 0)::int`.as('run_count'),
      hasSlackWebhook: sql<boolean>`${projects.slackWebhookUrl} is not null`.as('has_slack_webhook'),
      lastRunAt: sql<string | null>`"stats"."last_run_at"`.as('last_run_at'),
      latestScore: latestRunSub.score,
      latestCritical: latestRunSub.criticalIssues
    })
    .from(projects)
    .leftJoinLateral(runStatsSub, sql`true`)
    .leftJoinLateral(latestRunSub, sql`true`)
    .where(demoSlug ? eq(projects.slug, demoSlug) : undefined)
    .orderBy(sql`"stats"."last_run_at" desc nulls last`, projects.slug)
    .limit(limit)
    .offset(offset)
}

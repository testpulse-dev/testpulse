import type { FastifyInstance } from 'fastify'
import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '../db/index.js'
import { coverageTargets, projects, runEndpoints, runs, scenarioRuns } from '../db/schema.js'
import { encryptIfNeeded } from '../crypto.js'
import { isAllowedWebhookUrl } from '../webhook.js'
import { requireAdmin, requireAuth } from '../gate.js'
import { publicProject } from '../project-view.js'
import { indexTargets } from '../path-match.js'
import { intParam } from '../stats.js'
import {
  buildProjectsSummaryQuery,
  findProjectBySlug,
  projectUpdateSchema
} from '../services/projects.js'
import { diffScenarioStatuses, diffScenarioTimings } from '../services/scenarios.js'

export async function projectsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)

  app.get('/api/projects', async (req) => {
    const q = (req.query ?? {}) as { limit?: string; offset?: string }
    const limit = intParam(q.limit, 100, 1, 500)
    const offset = intParam(q.offset, 0, 0, 1_000_000)
    const demoSlug = req.auth?.kind === 'demo' ? req.auth.slug : undefined
    const rows = await buildProjectsSummaryQuery(demoSlug, limit, offset)
    return { projects: rows }
  })

  app.patch('/api/projects/:slug', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const body = projectUpdateSchema.safeParse(req.body)
    if (!body.success) { reply.code(400); return { error: 'invalid payload', details: body.error.flatten() } }

    const updates: Record<string, unknown> = {}
    if (body.data.name !== undefined) updates.name = body.data.name
    if (body.data.slackWebhookUrl && !isAllowedWebhookUrl(body.data.slackWebhookUrl)) {
      reply.code(400)
      return { error: 'slackWebhookUrl must be an https Slack webhook (hooks.slack.com); other hosts need WEBHOOK_ALLOWED_HOSTS' }
    }
    if (body.data.slackWebhookUrl !== undefined) {
      updates.slackWebhookUrl = body.data.slackWebhookUrl && body.data.slackWebhookUrl.length > 0
        ? encryptIfNeeded(body.data.slackWebhookUrl)
        : null
    }

    if (Object.keys(updates).length === 0) return { project: publicProject(project) }

    const [updated] = await db
      .update(projects)
      .set(updates)
      .where(eq(projects.id, project.id))
      .returning()
    return { project: publicProject(updated) }
  })

  app.get('/api/projects/:slug/branches', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const rows = await db
      .select({
        branch: runs.branch,
        runCount: sql<number>`count(*)::int`.as('run_count'),
        lastRunAt: sql<string>`max(${runs.createdAt})`.as('last_run_at')
      })
      .from(runs)
      .where(eq(runs.projectId, project.id))
      .groupBy(runs.branch)
      .orderBy(sql`max(${runs.createdAt}) desc`)
      .limit(500)

    return {
      branches: rows
        .filter(r => r.branch !== null)
        .map(r => ({ branch: r.branch as string, runCount: r.runCount, lastRunAt: r.lastRunAt }))
    }
  })

  app.get('/api/projects/:slug/branch-comparison', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const q = req.query as { base?: string; compare?: string }
    if (!q.base || !q.compare || q.base.length > 200 || q.compare.length > 200) {
      reply.code(400)
      return { error: 'base and compare query params required' }
    }

    async function latestRunOnBranch(branch: string) {
      const [r] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, project.id), eq(runs.branch, branch)))
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(1)
      return r ?? null
    }

    const [baseRun, compareRun] = await Promise.all([
      latestRunOnBranch(q.base),
      latestRunOnBranch(q.compare)
    ])
    if (!baseRun || !compareRun) {
      reply.code(404)
      return { error: 'no runs on one or both branches', base: !!baseRun, compare: !!compareRun }
    }

    const [baseScenarios, compareScenarios, baseEndpoints, compareEndpoints, targets] = await Promise.all([
      db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, baseRun.id)),
      db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, compareRun.id)),
      db.selectDistinct({ verb: runEndpoints.verb, path: runEndpoints.path }).from(runEndpoints).where(eq(runEndpoints.runId, baseRun.id)),
      db.selectDistinct({ verb: runEndpoints.verb, path: runEndpoints.path }).from(runEndpoints).where(eq(runEndpoints.runId, compareRun.id)),
      db.select({ verb: coverageTargets.verb, path: coverageTargets.path }).from(coverageTargets).where(eq(coverageTargets.projectId, project.id))
    ])

    const targetIndex = indexTargets(targets)
    const computeCoverage = (eps: Array<{ verb: string; path: string }>): number | null =>
      targets.length === 0 ? null : Math.round((targetIndex.covered(eps).size / targets.length) * 100)

    const statusDiff = diffScenarioStatuses(baseScenarios, compareScenarios)
    const timingDiff = diffScenarioTimings(baseScenarios, compareScenarios)
    const toBranchTiming = (e: typeof timingDiff.slower[number]) => ({
      suite: e.suite,
      classname: e.classname,
      name: e.name,
      baseMs: e.previousMs,
      compareMs: e.currentMs,
      deltaMs: e.deltaMs
    })

    return {
      base: {
        branch: q.base,
        runId: baseRun.id,
        score: baseRun.score,
        healthScore: baseRun.healthScore,
        criticals: baseRun.criticalIssues,
        createdAt: baseRun.createdAt,
        coveragePercent: computeCoverage(baseEndpoints)
      },
      compare: {
        branch: q.compare,
        runId: compareRun.id,
        score: compareRun.score,
        healthScore: compareRun.healthScore,
        criticals: compareRun.criticalIssues,
        createdAt: compareRun.createdAt,
        coveragePercent: computeCoverage(compareEndpoints)
      },
      scenarioChanges: {
        newFailures: statusDiff.newFailures.map(({ suite, classname, name, failureMessage }) => ({
          suite, classname, name, failureMessage
        })),
        fixed: statusDiff.fixed.map(({ suite, classname, name }) => ({ suite, classname, name })),
        slower: timingDiff.slower.map(toBranchTiming),
        faster: timingDiff.faster.map(toBranchTiming)
      }
    }
  })
}

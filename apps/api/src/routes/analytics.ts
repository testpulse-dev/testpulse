import type { FastifyInstance } from 'fastify'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../db/index.js'
import { issues, runs } from '../db/schema.js'
import { postWebhook } from '../webhook.js'
import { sanitizeError } from '../scan-safety.js'
import { requireAdmin, requireAuth } from '../gate.js'
import { chunked } from '../db/chunks.js'
import { recentRunIds } from '../db/history.js'
import { intParam } from '../stats.js'
import { findProjectBySlug } from '../services/projects.js'
import { computeHealthForRun } from '../services/health.js'
import {
  buildFlakyAggregateQuery,
  buildSlowestQuery,
  buildTrackedScenarioCountQuery,
  loadFlakyScenarioHistory,
  scenarioKey,
  type FlakyAggregateRow,
  type SlowestAggregateRow
} from '../services/scenarios.js'
import {
  buildDigest,
  digestDays,
  formatDigestSlackMessage,
  resolveDigestWebhook
} from '../services/digest.js'

const RETRY_RULES = [
  'karate-configure-retry-in-scenario',
  'karate-excessive-retry-window',
  'karate-retry-plus-sleep',
  'karate-explicit-sleep'
]

export interface AnalyticsDeps {
  findProject?: typeof findProjectBySlug
  getLatestRun?: (projectId: string) => Promise<{
    id: string
    createdAt: Date | string
    score: number
    criticalIssues: number
  } | undefined>
  computeHealth?: typeof computeHealthForRun
}

export function formatHealthResponse(
  latestRun: { id: string; createdAt: Date | string },
  health: Awaited<ReturnType<typeof computeHealthForRun>>
) {
  return {
    score: health.score,
    components: health.components,
    basedOn: {
      runId: latestRun.id,
      createdAt: latestRun.createdAt,
      totalScenariosTracked: health.totalScenariosTracked,
      coverageTargets: health.coverageTargets
    }
  }
}

export async function analyticsRoutes(app: FastifyInstance, opts: AnalyticsDeps = {}) {
  app.addHook('preHandler', requireAuth)
  const lookupProject = opts.findProject ?? findProjectBySlug
  const computeHealth = opts.computeHealth ?? computeHealthForRun
  const lookupLatestRun = opts.getLatestRun ?? (async (projectId: string) => {
    const [latest] = await db
      .select()
      .from(runs)
      .where(eq(runs.projectId, projectId))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1)
    return latest
  })

  app.get('/api/projects/:slug/slowest', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const q = (req.query ?? {}) as { limit?: string; offset?: string }
    const limit = intParam(q.limit, 15, 1, 100)
    const offset = intParam(q.offset, 0, 0, 1_000_000)

    const res = await db.execute<SlowestAggregateRow>(buildSlowestQuery(project.id, limit, offset))
    const slowest = res.rows.map(r => ({
      suite: r.suite,
      name: r.name,
      classname: r.classname,
      appearances: r.appearances,
      fails: r.fails,
      avgMs: r.avg_ms,
      maxMs: r.max_ms,
      p95Ms: r.p95_ms
    }))
    const totalTimeInSampleMs = slowest.reduce((acc, s) => acc + s.avgMs * s.appearances, 0)
    return { slowest, totalTimeInSampleMs }
  })

  app.get('/api/projects/:slug/flaky', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const q = (req.query ?? {}) as { minRuns?: string; limit?: string; offset?: string }
    const minRuns = intParam(q.minRuns, 3, 2, 1000)
    const limit = intParam(q.limit, 50, 1, 200)
    const offset = intParam(q.offset, 0, 0, 1_000_000)

    const flakyRes = await db.execute<FlakyAggregateRow>(buildFlakyAggregateQuery(project.id, minRuns, limit, offset))
    const flakyRows = flakyRes.rows

    let totalScenariosTracked = flakyRows[0]?.total_scenarios_tracked ?? 0
    if (flakyRows.length === 0) {
      const countRes = await db.execute<{ total_scenarios_tracked: number }>(buildTrackedScenarioCountQuery(project.id))
      totalScenariosTracked = countRes.rows[0]?.total_scenarios_tracked ?? 0
      return { flaky: [], minRuns, totalScenariosTracked }
    }

    const historyByKey = await loadFlakyScenarioHistory(project.id, flakyRows)
    const flakyNames = Array.from(new Set(flakyRows.map(f => f.name).filter((n): n is string => !!n)))
    const hintsByScenario = new Map<string, Set<string>>()
    for (const batch of chunked(flakyNames)) {
      const batchRows = await db
        .select({ scenarioName: issues.scenarioName, rule: issues.rule })
        .from(issues)
        .where(and(
          inArray(issues.runId, recentRunIds(project.id)),
          inArray(issues.scenarioName, batch),
          inArray(issues.rule, RETRY_RULES)
        ))
      for (const row of batchRows) {
        if (!row.scenarioName) continue
        const set = hintsByScenario.get(row.scenarioName) ?? new Set<string>()
        set.add(row.rule)
        hintsByScenario.set(row.scenarioName, set)
      }
    }

    const flaky = flakyRows.map(r => ({
      suite: r.suite,
      name: r.name,
      classname: r.classname,
      appearances: r.appearances,
      passes: r.passes,
      fails: r.fails,
      passRate: r.pass_rate,
      flipCount: r.flip_count,
      history: historyByKey.get(scenarioKey(r)) ?? [],
      staticHints: Array.from(hintsByScenario.get(r.name) ?? []).sort()
    }))

    return { flaky, minRuns, totalScenariosTracked }
  })

  app.get('/api/projects/:slug/health', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await lookupProject(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const latestRun = await lookupLatestRun(project.id)
    if (!latestRun) return { score: null, note: 'no runs yet', components: [] }

    const runCreatedAt = latestRun.createdAt instanceof Date ? latestRun.createdAt : new Date(latestRun.createdAt)
    const health = await computeHealth(
      project.id, latestRun.id, runCreatedAt, latestRun.score, latestRun.criticalIssues
    )

    return formatHealthResponse(latestRun, health)
  })

  app.get('/api/projects/:slug/health-trend', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const rows = await db
      .select({ id: runs.id, createdAt: runs.createdAt, score: runs.score, healthScore: runs.healthScore })
      .from(runs)
      .where(inArray(runs.id, recentRunIds(project.id)))
      .orderBy(runs.createdAt, runs.id)

    return {
      trend: rows.map(r => ({
        runId: r.id,
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        staticScore: r.score,
        healthScore: r.healthScore
      }))
    }
  })

  app.get('/api/projects/:slug/digest', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    return buildDigest(project, digestDays((req.query as { days?: string })?.days))
  })

  app.post('/api/projects/:slug/digest/send', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const webhook = resolveDigestWebhook(project.slackWebhookUrl)
    if (!webhook.ok) {
      if (webhook.status === 500) {
        req.log.error({ project: slug }, 'stored Slack webhook URL could not be decrypted; check ENCRYPTION_KEY')
      }
      reply.code(webhook.status)
      return { error: webhook.error }
    }

    const digest = await buildDigest(project, digestDays((req.body as { days?: number } | undefined)?.days))
    const { preview, body } = formatDigestSlackMessage(digest)

    try {
      const webhookRes = await postWebhook(webhook.url, body)
      await webhookRes.body?.cancel().catch(() => {})
      if (!webhookRes.ok) {
        reply.code(502)
        return { error: `Slack rejected: ${webhookRes.status}` }
      }
    } catch (err) {
      reply.code(502)
      return { error: `Slack delivery failed: ${sanitizeError(err, [webhook.url])}` }
    }

    return { delivered: true, preview }
  })
}

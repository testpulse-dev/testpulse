import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../db/index.js'
import { projects, runs, issues, ignores, runEndpoints, coverageTargets, scenarioRuns, gapSuggestions, projectDocs } from '../db/schema.js'
import { encryptIfNeeded, decryptIfNeeded } from '../crypto.js'
import { isAllowedWebhookUrl, postWebhook, slackText } from '../webhook.js'
import { sanitizeError } from '../scan-safety.js'
import { requireAdmin, requireAuth } from '../gate.js'
import { isUuid } from '../ids.js'
import { storeRun } from '../db/store-run.js'
import { publicProject } from '../project-view.js'
import { chunked } from '../db/chunks.js'
import { indexTargets } from '../path-match.js'
import { recentRunIds } from '../db/history.js'
import { intParam, percentile } from '../stats.js'

const intakeSchema = z.object({
  projectSlug: z.string().min(1),
  projectName: z.string().min(1).optional(),
  commitSha: z.string().optional(),
  branch: z.string().optional(),
  score: z.number().int().min(0).max(100),
  filesScanned: z.number().int().min(0),
  issues: z.array(z.object({
    file: z.string(),
    line: z.number().int(),
    rule: z.string(),
    severity: z.enum(['critical', 'warning', 'info']),
    message: z.string(),
    fingerprint: z.string().optional(),
    scenarioName: z.string().optional()
  })),
  endpoints: z.array(z.object({
    verb: z.string(),
    path: z.string(),
    file: z.string().optional(),
    line: z.number().int().optional(),
    scenarioName: z.string().optional(),
    via: z.enum(['direct', 'helper']).optional()
  })).optional(),
  scenarioResults: z.array(z.object({
    suite: z.string(),
    name: z.string(),
    classname: z.string().nullable().optional(),
    status: z.enum(['pass', 'fail', 'skip', 'error']),
    durationMs: z.number().int().nullable().optional(),
    failureMessage: z.string().nullable().optional(),
    failureDetail: z.string().nullable().optional()
  })).optional()
})

const coverageTargetsSchema = z.object({
  source: z.string().optional(),
  targets: z.array(z.object({
    verb: z.string(),
    path: z.string(),
    operationId: z.string().optional(),
    summary: z.string().optional(),
    domain: z.string().optional()
  }))
})

const addIgnoreSchema = z.object({
  fingerprint: z.string().min(6).max(64),
  rule: z.string().optional(),
  file: z.string().optional(),
  line: z.number().int().optional(),
  reason: z.string().max(500).optional()
})

async function findProjectBySlug(slug: string) {
  const rows = await db.select().from(projects).where(eq(projects.slug, slug))
  return rows[0] ?? null
}

async function upsertProjectBySlug(slug: string, name?: string) {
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

/** Find the most recent prior run for a project that actually recorded scenario results (single indexed EXISTS query). */
async function findPreviousScenarios(projectId: string, before: Date) {
  const [prevRun] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(
      eq(runs.projectId, projectId),
      lt(runs.createdAt, before),
      sql`EXISTS (SELECT 1 FROM ${scenarioRuns} WHERE ${scenarioRuns.runId} = ${runs.id})`
    ))
    .orderBy(desc(runs.createdAt))
    .limit(1)
  if (!prevRun) return null
  const rows = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, prevRun.id))
  return { runId: prevRun.id, scenarios: rows }
}

export async function computeHealthForRun(projectId: string, thisRunId: string, thisRunCreatedAt: Date, thisRunScore: number, thisRunCriticals: number): Promise<{ score: number; components: Array<{ name: string; raw: string; score: number; weight: number }> }> {
  const targets = await db
    .select({ verb: coverageTargets.verb, path: coverageTargets.path })
    .from(coverageTargets)
    .where(eq(coverageTargets.projectId, projectId))

  let coveragePercent: number | null = null
  if (targets.length > 0) {
    const coveredRows = await db
      .selectDistinct({ verb: runEndpoints.verb, path: runEndpoints.path })
      .from(runEndpoints)
      .where(inArray(runEndpoints.runId, recentRunIds(projectId, new Date(thisRunCreatedAt.getTime() + 1))))
    coveragePercent = Math.round((indexTargets(targets).covered(coveredRows).size / targets.length) * 100)
  }

  const allScenariosUpTo = await db
    .select({ suite: scenarioRuns.suite, classname: scenarioRuns.classname, name: scenarioRuns.name, status: scenarioRuns.status })
    .from(scenarioRuns)
    .where(inArray(scenarioRuns.runId, recentRunIds(projectId, new Date(thisRunCreatedAt.getTime() + 1))))
  const keys = new Map<string, { passes: number; fails: number; appearances: number }>()
  for (const s of allScenariosUpTo) {
    const k = `${s.suite}::${s.classname ?? ''}::${s.name}`
    const b = keys.get(k) ?? { passes: 0, fails: 0, appearances: 0 }
    b.appearances += 1
    if (s.status === 'pass') b.passes += 1
    else if (s.status === 'fail' || s.status === 'error') b.fails += 1
    keys.set(k, b)
  }
  const flakyCount = Array.from(keys.values()).filter(b => b.appearances >= 3 && b.passes > 0 && b.fails > 0).length

  const thisScenarios = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, thisRunId))
  let regressionCount = 0
  if (thisScenarios.length > 0) {
    const prev = await findPreviousScenarios(projectId, thisRunCreatedAt)
    if (prev) {
      const prevMap = new Map<string, typeof prev.scenarios[number]>()
      const keyOf = (s: { suite: string; classname: string | null; name: string }) => `${s.suite}::${s.classname ?? ''}::${s.name}`
      for (const r of prev.scenarios) prevMap.set(keyOf(r), r)
      for (const c of thisScenarios) {
        if (!(c.status === 'fail' || c.status === 'error')) continue
        const p = prevMap.get(keyOf(c))
        if (!p || !(p.status === 'fail' || p.status === 'error')) regressionCount += 1
      }
    }
  }

  const staticScore = thisRunScore
  const coverageScore = coveragePercent ?? 0
  const flakyScore = Math.max(0, 100 - flakyCount * 8)
  const regressionScore = Math.max(0, 100 - regressionCount * 12)
  const criticalScore = Math.max(0, 100 - thisRunCriticals * 10)

  const components = [
    { name: 'Static quality', raw: `${staticScore}/100`, score: staticScore, weight: 30 },
    { name: 'API coverage', raw: coveragePercent === null ? 'no spec' : `${coveragePercent}%`, score: coverageScore, weight: coveragePercent === null ? 0 : 30 },
    { name: 'Stability (flaky)', raw: `${flakyCount} flaky`, score: flakyScore, weight: 15 },
    { name: 'No regressions', raw: `${regressionCount} new failure${regressionCount === 1 ? '' : 's'}`, score: regressionScore, weight: 10 },
    { name: 'No criticals', raw: `${thisRunCriticals} critical`, score: criticalScore, weight: 10 }
  ]
  const totalWeight = components.reduce((a, c) => a + c.weight, 0)
  const weightedSum = components.reduce((a, c) => a + c.score * c.weight, 0)
  const health = totalWeight > 0 ? Math.round(weightedSum / totalWeight) : 0
  return { score: health, components }
}

async function fireSlackWebhookIfNeeded(
  project: { id: string; slug: string; name: string; slackWebhookUrl: string | null },
  run: { id: string; score: number; criticalIssues: number; totalIssues: number; branch: string | null; commitSha: string | null; createdAt: Date | string }
): Promise<void> {
  const webhookUrl = decryptIfNeeded(project.slackWebhookUrl)
  if (!webhookUrl) return

  const currentScenarios = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, run.id))
  let newFailures: Array<{ suite: string; classname: string | null; name: string }> = []

  if (currentScenarios.length > 0) {
    const createdAt = run.createdAt instanceof Date ? run.createdAt : new Date(run.createdAt)
    const prev = await findPreviousScenarios(project.id, createdAt)
    if (prev) {
      const prevByKey = new Map<string, typeof prev.scenarios[number]>()
      const keyOf = (s: { suite: string; classname: string | null; name: string }) =>
        `${s.suite}::${s.classname ?? ''}::${s.name}`
      for (const s of prev.scenarios) prevByKey.set(keyOf(s), s)

      for (const c of currentScenarios) {
        const wasFail = (c.status === 'fail' || c.status === 'error')
        if (!wasFail) continue
        const p = prevByKey.get(keyOf(c))
        if (!p || !(p.status === 'fail' || p.status === 'error')) {
          newFailures.push({ suite: c.suite, classname: c.classname, name: c.name })
        }
      }
    }
  }

  const hasRegressions = newFailures.length > 0
  const hasCriticals = run.criticalIssues > 0
  if (!hasRegressions && !hasCriticals) return

  const headline = hasRegressions
    ? `:warning: *${slackText(project.name)}* — ${newFailures.length} new test regression${newFailures.length > 1 ? 's' : ''}`
    : `:warning: *${slackText(project.name)}* — ${run.criticalIssues} critical issue${run.criticalIssues > 1 ? 's' : ''}`
  const meta = [
    `Score: *${run.score}/100*`,
    run.branch ? `branch: \`${slackText(run.branch)}\`` : null,
    run.commitSha ? `commit: \`${slackText(run.commitSha.slice(0, 7))}\`` : null
  ].filter(Boolean).join(' · ')

  const regressionList = newFailures.slice(0, 5).map(f => `• \`${slackText(f.classname ?? f.suite)}\` — ${slackText(f.name)}`).join('\n')
  const more = newFailures.length > 5 ? `\n…and ${newFailures.length - 5} more.` : ''

  const body = {
    text: headline,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: headline } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: meta }] },
      ...(hasRegressions ? [{
        type: 'section',
        text: { type: 'mrkdwn', text: `*New failures:*\n${regressionList}${more}` }
      }] : []),
      { type: 'context', elements: [{ type: 'mrkdwn', text: `Run id: \`${run.id}\`` }] }
    ]
  }

  try {
    const res = await postWebhook(webhookUrl, body)
    await res.body?.cancel().catch(() => {})
    if (!res.ok) {
      console.error(`slack webhook rejected: HTTP ${res.status}`)
    }
  } catch (err) {
    console.error('slack webhook failed:', sanitizeError(err, [webhookUrl]))
  }
}

async function buildDigest(project: { id: string; slug: string; name: string }, days: number) {
  const windowStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000)

  const windowRuns = await db
    .select()
    .from(runs)
    .where(and(eq(runs.projectId, project.id), gte(runs.createdAt, windowStart)))
    .orderBy(runs.createdAt)

  const scores = windowRuns.map(r => r.score)
  const scoreRange = scores.length > 0
    ? { min: Math.min(...scores), max: Math.max(...scores), latest: scores[scores.length - 1] }
    : null

  const scenariosInWindow = windowRuns.length > 0
    ? await db
      .select({
        suite: scenarioRuns.suite,
        classname: scenarioRuns.classname,
        name: scenarioRuns.name,
        status: scenarioRuns.status,
        durationMs: scenarioRuns.durationMs
      })
      .from(scenarioRuns)
      .innerJoin(runs, eq(scenarioRuns.runId, runs.id))
      .where(and(eq(runs.projectId, project.id), gte(runs.createdAt, windowStart)))
    : []

  type ScenarioAgg = { suite: string; classname: string | null; name: string; passes: number; fails: number; appearances: number; samples: number[] }
  const aggByKey = new Map<string, ScenarioAgg>()
  for (const s of scenariosInWindow) {
    const key = `${s.suite}::${s.classname ?? ''}::${s.name}`
    const b = aggByKey.get(key) ?? { suite: s.suite, classname: s.classname, name: s.name, passes: 0, fails: 0, appearances: 0, samples: [] }
    b.appearances += 1
    if (s.status === 'pass') b.passes += 1
    else if (s.status === 'fail' || s.status === 'error') b.fails += 1
    if (s.durationMs !== null && s.durationMs !== undefined) b.samples.push(s.durationMs)
    aggByKey.set(key, b)
  }

  const flakyTop = Array.from(aggByKey.values())
    .filter(b => b.appearances >= 3 && b.passes > 0 && b.fails > 0)
    .map(b => ({ suite: b.suite, classname: b.classname, name: b.name, passRate: Math.round((b.passes / (b.passes + b.fails)) * 100), appearances: b.appearances }))
    .sort((a, b) => a.passRate - b.passRate)
    .slice(0, 5)

  const slowestTop = Array.from(aggByKey.values())
    .filter(b => b.samples.length > 0)
    .map(b => {
      const avg = Math.round(b.samples.reduce((x, y) => x + y, 0) / b.samples.length)
      return { suite: b.suite, classname: b.classname, name: b.name, avgMs: avg, appearances: b.appearances }
    })
    .sort((a, b) => b.avgMs - a.avgMs)
    .slice(0, 5)

  const gapSuggestionsInWindow = await db
    .select({ count: sql<number>`count(*)::int`.as('count') })
    .from(gapSuggestions)
    .where(and(eq(gapSuggestions.projectId, project.id), gte(gapSuggestions.createdAt, windowStart)))
  const newSuggestionCount = gapSuggestionsInWindow[0]?.count ?? 0

  const totalCriticals = windowRuns.reduce((a, r) => a + r.criticalIssues, 0)

  return {
    project: { slug: project.slug, name: project.name },
    windowDays: days,
    windowStart: windowStart.toISOString(),
    runsInWindow: windowRuns.length,
    scoreRange,
    totalCriticals,
    flakyTop,
    slowestTop,
    newSuggestionCount
  }
}

function digestDays(raw: unknown): number {
  const n = Number(raw ?? 7)
  return Number.isFinite(n) ? Math.max(1, Math.min(90, Math.round(n))) : 7
}

export async function runsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)

  app.get('/api/projects', async (req) => {
    const demoSlug = req.auth?.kind === 'demo' ? req.auth.slug : undefined
    const rows = await db
      .select({
        slug: projects.slug,
        name: projects.name,
        runCount: sql<number>`count(${runs.id})::int`.as('run_count'),
        hasSlackWebhook: sql<boolean>`${projects.slackWebhookUrl} is not null`.as('has_slack_webhook'),
        lastRunAt: sql<string | null>`max(${runs.createdAt})`.as('last_run_at'),
        latestScore: sql<number | null>`(array_agg(${runs.score} order by ${runs.createdAt} desc))[1]`.as('latest_score'),
        latestCritical: sql<number | null>`(array_agg(${runs.criticalIssues} order by ${runs.createdAt} desc))[1]`.as('latest_critical')
      })
      .from(projects)
      .leftJoin(runs, eq(runs.projectId, projects.id))
      .where(demoSlug ? eq(projects.slug, demoSlug) : undefined)
      .groupBy(projects.id, projects.slug, projects.name)
      .orderBy(sql`max(${runs.createdAt}) desc nulls last`)

    return { projects: rows }
  })

  app.post('/api/runs', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const parsed = intakeSchema.safeParse(req.body)
    if (!parsed.success) {
      reply.code(400)
      return { error: 'invalid payload', details: parsed.error.flatten() }
    }
    const body = parsed.data


    const project = await upsertProjectBySlug(body.projectSlug, body.projectName)

    const critical = body.issues.filter(i => i.severity === 'critical').length

    const run = await storeRun({
      run: {
        projectId: project.id,
        commitSha: body.commitSha,
        branch: body.branch,
        score: body.score,
        totalIssues: body.issues.length,
        criticalIssues: critical,
        filesScanned: body.filesScanned
      },
      issues: body.issues,
      endpoints: (body.endpoints ?? []).map(({ via: _via, ...e }) => e),
      scenarios: body.scenarioResults ?? []
    })

    try {
      const runCreatedAt = run.createdAt instanceof Date ? run.createdAt : new Date(run.createdAt)
      const health = await computeHealthForRun(project.id, run.id, runCreatedAt, run.score, critical)
      await db.update(runs).set({ healthScore: health.score }).where(eq(runs.id, run.id))
    } catch (err) {
      console.error('health computation failed', err)
    }

    fireSlackWebhookIfNeeded(project, run).catch(err => console.error('slack webhook error', err))

    reply.code(201)
    return { runId: run.id, projectId: project.id, score: run.score }
  })

  app.post('/api/projects/:slug/docs', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await upsertProjectBySlug(slug)

    const body = z.object({
      filename: z.string().min(1),
      contentText: z.string().min(1),
      chunks: z.array(z.object({
        index: z.number().int(),
        heading: z.string().nullable(),
        text: z.string()
      })),
      charCount: z.number().int(),
      source: z.string().default('upload')
    }).safeParse(req.body)

    if (!body.success) { reply.code(400); return { error: 'invalid', details: body.error.flatten() } }

    const [row] = await db
      .insert(projectDocs)
      .values({
        projectId: project.id,
        filename: body.data.filename,
        contentText: body.data.contentText,
        chunks: body.data.chunks,
        charCount: body.data.charCount,
        source: body.data.source
      })
      .onConflictDoUpdate({
        target: [projectDocs.projectId, projectDocs.filename],
        set: {
          contentText: body.data.contentText,
          chunks: body.data.chunks,
          charCount: body.data.charCount,
          source: body.data.source
        }
      })
      .returning({ id: projectDocs.id, inserted: sql<boolean>`(xmax = 0)` })

    if (row.inserted) {
      reply.code(201)
      return { created: true, id: row.id }
    }
    return { updated: true, id: row.id }
  })

  app.get('/api/projects/:slug/docs', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'not found' } }

    const rows = await db
      .select({ id: projectDocs.id, filename: projectDocs.filename, charCount: projectDocs.charCount, source: projectDocs.source, createdAt: projectDocs.createdAt })
      .from(projectDocs)
      .where(eq(projectDocs.projectId, project.id))
      .orderBy(projectDocs.filename)

    return { docs: rows }
  })

  app.delete('/api/projects/:slug/docs/:docId', async (req, reply) => {
    const { slug, docId } = req.params as { slug: string; docId: string }
    const project = await findProjectBySlug(slug)
    if (!project || !isUuid(docId)) { reply.code(404); return { error: 'not found' } }
    // scoped to the project in the URL: that is the project the caller was authorized for
    const deleted = await db.delete(projectDocs)
      .where(and(eq(projectDocs.id, docId), eq(projectDocs.projectId, project.id)))
      .returning({ id: projectDocs.id })
    if (deleted.length === 0) { reply.code(404); return { error: 'not found' } }
    reply.code(200)
    return { deleted: docId }
  })

  app.get('/api/runs/:id/regressions', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) { reply.code(404); return { error: 'run not found' } }
    const [run] = await db.select().from(runs).where(eq(runs.id, id))
    if (!run) { reply.code(404); return { error: 'run not found' } }

    const current = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, id))
    if (current.length === 0) {
      return { newFailures: [], fixed: [], previousRunId: null, totalComparedAgainst: 0, note: 'no scenario results in this run' }
    }

    const prev = await findPreviousScenarios(run.projectId, run.createdAt)
    if (!prev) {
      return { newFailures: [], fixed: [], previousRunId: null, totalComparedAgainst: 0, note: 'no previous run with scenarios' }
    }
    const previousRunId = prev.runId
    const prevScenarios = prev.scenarios

    const keyOf = (s: { suite: string; classname: string | null; name: string }) =>
      `${s.suite}::${s.classname ?? ''}::${s.name}`
    const prevByKey = new Map<string, typeof prevScenarios[number]>()
    for (const s of prevScenarios) prevByKey.set(keyOf(s), s)

    const newFailures: Array<{ suite: string; classname: string | null; name: string; failureMessage: string | null; previousStatus: string | 'missing' }> = []
    const fixed: Array<{ suite: string; classname: string | null; name: string; previousMessage: string | null }> = []

    for (const c of current) {
      const prev = prevByKey.get(keyOf(c))
      const isCurrentFail = c.status === 'fail' || c.status === 'error'
      const prevStatus = prev?.status ?? 'missing'
      const wasPrevFail = prev && (prev.status === 'fail' || prev.status === 'error')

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
          previousMessage: prev!.failureMessage
        })
      }
    }

    return {
      newFailures,
      fixed,
      previousRunId,
      totalComparedAgainst: prevScenarios.length
    }
  })

  app.get('/api/projects/:slug/slowest', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const limit = intParam((req.query as { limit?: string })?.limit, 15, 1, 100)

    const rows = await db
      .select({
        suite: scenarioRuns.suite,
        name: scenarioRuns.name,
        classname: scenarioRuns.classname,
        durationMs: scenarioRuns.durationMs,
        status: scenarioRuns.status
      })
      .from(scenarioRuns)
      .where(inArray(scenarioRuns.runId, recentRunIds(project.id)))

    type Agg = { suite: string; name: string; classname: string | null; samples: number[]; appearances: number; fails: number }
    const agg = new Map<string, Agg>()

    for (const r of rows) {
      if (r.durationMs === null || r.durationMs === undefined) continue
      const key = `${r.suite}::${r.classname ?? ''}::${r.name}`
      const bucket = agg.get(key) ?? { suite: r.suite, name: r.name, classname: r.classname, samples: [], appearances: 0, fails: 0 }
      bucket.samples.push(r.durationMs)
      bucket.appearances += 1
      if (r.status === 'fail' || r.status === 'error') bucket.fails += 1
      agg.set(key, bucket)
    }

    const out = Array.from(agg.values()).map(a => {
      const sorted = [...a.samples].sort((x, y) => x - y)
      const avg = Math.round(sorted.reduce((x, y) => x + y, 0) / sorted.length)
      const max = sorted[sorted.length - 1]
      const p95 = percentile(sorted, 95)
      return {
        suite: a.suite,
        name: a.name,
        classname: a.classname,
        appearances: a.appearances,
        fails: a.fails,
        avgMs: avg,
        maxMs: max,
        p95Ms: p95
      }
    }).sort((a, b) => b.avgMs - a.avgMs).slice(0, limit)

    const totalMs = out.reduce((acc, s) => acc + s.avgMs * s.appearances, 0)
    return { slowest: out, totalTimeInSampleMs: totalMs }
  })

  app.patch('/api/projects/:slug', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const body = z.object({
      name: z.string().min(1).optional(),
      slackWebhookUrl: z.string().nullable().optional()
    }).safeParse(req.body)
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

  app.get('/api/runs/:id/scenarios', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) { reply.code(404); return { error: 'run not found' } }
    const rows = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, id))
    if (rows.length === 0) { reply.code(200); return { scenarios: [], counts: { pass: 0, fail: 0, skip: 0, error: 0 } } }
    const counts = { pass: 0, fail: 0, skip: 0, error: 0 }
    for (const s of rows) counts[s.status as keyof typeof counts] += 1
    return { scenarios: rows, counts }
  })

  app.get('/api/projects/:slug/flaky', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const minRuns = intParam((req.query as { minRuns?: string })?.minRuns, 3, 2, 1000)

    const rows = await db
      .select({
        suite: scenarioRuns.suite,
        name: scenarioRuns.name,
        classname: scenarioRuns.classname,
        status: scenarioRuns.status,
        runId: scenarioRuns.runId,
        createdAt: runs.createdAt,
        failureMessage: scenarioRuns.failureMessage
      })
      .from(scenarioRuns)
      .innerJoin(runs, eq(scenarioRuns.runId, runs.id))
      .where(inArray(runs.id, recentRunIds(project.id)))
      .orderBy(runs.createdAt)

    type Key = string
    const groups = new Map<Key, {
      suite: string
      name: string
      classname: string | null
      appearances: number
      passes: number
      fails: number
      skips: number
      history: Array<{ createdAt: string; status: string; runId: string; failureMessage: string | null }>
    }>()

    for (const r of rows) {
      const key = `${r.suite}::${r.classname ?? ''}::${r.name}`
      const bucket = groups.get(key) ?? {
        suite: r.suite,
        name: r.name,
        classname: r.classname,
        appearances: 0,
        passes: 0,
        fails: 0,
        skips: 0,
        history: []
      }
      bucket.appearances += 1
      if (r.status === 'pass') bucket.passes += 1
      else if (r.status === 'fail' || r.status === 'error') bucket.fails += 1
      else if (r.status === 'skip') bucket.skips += 1
      bucket.history.push({
        createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
        status: r.status,
        runId: r.runId,
        failureMessage: r.failureMessage
      })
      groups.set(key, bucket)
    }

    const flaky: Array<{
      suite: string; name: string; classname: string | null;
      appearances: number; passes: number; fails: number;
      passRate: number; flipCount: number;
      history: Array<{ createdAt: string; status: string; runId: string; failureMessage: string | null }>
    }> = []

    for (const g of groups.values()) {
      if (g.appearances < minRuns) continue
      const executed = g.passes + g.fails
      if (executed === 0) continue
      if (g.passes === 0 || g.fails === 0) continue

      let flipCount = 0
      let prev: string | null = null
      for (const h of g.history) {
        if (h.status === 'skip') continue
        if (prev !== null && prev !== h.status) flipCount += 1
        prev = h.status
      }

      flaky.push({
        suite: g.suite,
        name: g.name,
        classname: g.classname,
        appearances: g.appearances,
        passes: g.passes,
        fails: g.fails,
        passRate: Math.round((g.passes / executed) * 100),
        flipCount,
        history: g.history
      })
    }

    flaky.sort((a, b) => b.flipCount - a.flipCount || a.passRate - b.passRate)

    const RETRY_RULES = [
      'karate-configure-retry-in-scenario',
      'karate-excessive-retry-window',
      'karate-retry-plus-sleep',
      'karate-explicit-sleep'
    ]

    const flakyNames = flaky.map(f => f.name).filter((n): n is string => !!n)
    const scenarioIssueRows: Array<{ scenarioName: string | null; rule: string }> = []
    for (const batch of chunked(flakyNames)) {
      const batchRows = await db
        .select({
          scenarioName: issues.scenarioName,
          rule: issues.rule
        })
        .from(issues)
        .where(and(
          inArray(issues.runId, recentRunIds(project.id)),
          inArray(issues.scenarioName, batch),
          inArray(issues.rule, RETRY_RULES)
        ))
      scenarioIssueRows.push(...batchRows)
    }

    const hintsByScenario = new Map<string, Set<string>>()
    for (const row of scenarioIssueRows) {
      if (!row.scenarioName) continue
      const set = hintsByScenario.get(row.scenarioName) ?? new Set<string>()
      set.add(row.rule)
      hintsByScenario.set(row.scenarioName, set)
    }

    const enriched = flaky.map(f => ({
      ...f,
      staticHints: Array.from(hintsByScenario.get(f.name) ?? []).sort()
    }))

    return { flaky: enriched, minRuns, totalScenariosTracked: groups.size }
  })

  app.get('/api/projects/:slug/health', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const [latestRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.projectId, project.id))
      .orderBy(desc(runs.createdAt))
      .limit(1)

    if (!latestRun) return { score: null, note: 'no runs yet', components: [] }

    const runCreatedAt = latestRun.createdAt instanceof Date ? latestRun.createdAt : new Date(latestRun.createdAt)
    const { score, components } = await computeHealthForRun(project.id, latestRun.id, runCreatedAt, latestRun.score, latestRun.criticalIssues)

    return {
      score,
      components,
      basedOn: {
        runId: latestRun.id,
        createdAt: latestRun.createdAt
      }
    }
  })

  app.get('/api/projects/:slug/health-trend', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const rows = await db
      .select({ id: runs.id, createdAt: runs.createdAt, score: runs.score, healthScore: runs.healthScore })
      .from(runs)
      .where(inArray(runs.id, recentRunIds(project.id)))
      .orderBy(runs.createdAt)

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
    const digestWebhookUrl = decryptIfNeeded(project.slackWebhookUrl)
    if (!digestWebhookUrl) { reply.code(400); return { error: 'project has no Slack webhook configured' } }

    const digest = await buildDigest(project, digestDays((req.body as { days?: number } | undefined)?.days))

    const lines: string[] = []
    lines.push(`:chart_with_upwards_trend: *${slackText(digest.project.name)}* — weekly digest (last ${digest.windowDays}d)`)
    if (!digest.scoreRange) {
      lines.push(`_No runs in the window._`)
    } else {
      lines.push(`Runs: *${digest.runsInWindow}* · score range *${digest.scoreRange.min}–${digest.scoreRange.max}* (latest ${digest.scoreRange.latest}) · criticals ${digest.totalCriticals} · new suggestions ${digest.newSuggestionCount}`)
    }
    if (digest.flakyTop.length > 0) {
      lines.push('')
      lines.push(`*Top flaky:*`)
      for (const f of digest.flakyTop) lines.push(`• ${slackText(f.name)} — ${f.passRate}% pass`)
    }
    if (digest.slowestTop.length > 0) {
      lines.push('')
      lines.push(`*Slowest:*`)
      for (const s of digest.slowestTop) {
        const dur = s.avgMs < 1000 ? `${s.avgMs}ms` : `${(s.avgMs / 1000).toFixed(1)}s`
        lines.push(`• ${slackText(s.name)} — ${dur} avg`)
      }
    }

    const body = {
      text: lines[0],
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }
      ]
    }

    try {
      const webhookRes = await postWebhook(digestWebhookUrl, body)
      await webhookRes.body?.cancel().catch(() => {})
      if (!webhookRes.ok) {
        reply.code(502)
        return { error: `Slack rejected: ${webhookRes.status}` }
      }
    } catch (err) {
      reply.code(502)
      return { error: `Slack delivery failed: ${sanitizeError(err, [digestWebhookUrl])}` }
    }

    return { delivered: true, preview: lines.join('\n') }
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

    return { branches: rows.filter(r => r.branch !== null).map(r => ({ branch: r.branch as string, runCount: r.runCount, lastRunAt: r.lastRunAt })) }
  })

  app.get('/api/projects/:slug/branch-comparison', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const q = req.query as { base?: string; compare?: string }
    if (!q.base || !q.compare) { reply.code(400); return { error: 'base and compare query params required' } }

    async function latestRunOnBranch(branch: string) {
      const [r] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, project.id), eq(runs.branch, branch)))
        .orderBy(desc(runs.createdAt))
        .limit(1)
      return r ?? null
    }

    const baseRun = await latestRunOnBranch(q.base)
    const compareRun = await latestRunOnBranch(q.compare)
    if (!baseRun || !compareRun) {
      reply.code(404)
      return { error: 'no runs on one or both branches', base: !!baseRun, compare: !!compareRun }
    }

    async function scenariosForRun(runId: string) {
      return await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, runId))
    }
    async function endpointsForRun(runId: string) {
      const rows = await db
        .selectDistinct({ verb: runEndpoints.verb, path: runEndpoints.path })
        .from(runEndpoints)
        .where(eq(runEndpoints.runId, runId))
      return rows
    }

    const [baseScenarios, compareScenarios, baseEndpoints, compareEndpoints, targets] = await Promise.all([
      scenariosForRun(baseRun.id),
      scenariosForRun(compareRun.id),
      endpointsForRun(baseRun.id),
      endpointsForRun(compareRun.id),
      db.select({ verb: coverageTargets.verb, path: coverageTargets.path })
        .from(coverageTargets)
        .where(eq(coverageTargets.projectId, project.id))
    ])

    const targetIndex = indexTargets(targets)
    function computeCoverage(eps: Array<{ verb: string; path: string }>): number | null {
      if (targets.length === 0) return null
      return Math.round((targetIndex.covered(eps).size / targets.length) * 100)
    }

    const keyOf = (s: { suite: string; classname: string | null; name: string }) =>
      `${s.suite}::${s.classname ?? ''}::${s.name}`
    const baseByKey = new Map<string, typeof baseScenarios[number]>()
    for (const s of baseScenarios) baseByKey.set(keyOf(s), s)

    const newFailures: Array<{ suite: string; classname: string | null; name: string; failureMessage: string | null }> = []
    const fixed: Array<{ suite: string; classname: string | null; name: string }> = []
    const slower: Array<{ suite: string; classname: string | null; name: string; baseMs: number; compareMs: number; deltaMs: number }> = []
    const faster: Array<{ suite: string; classname: string | null; name: string; baseMs: number; compareMs: number; deltaMs: number }> = []

    for (const c of compareScenarios) {
      const b = baseByKey.get(keyOf(c))
      const cFail = c.status === 'fail' || c.status === 'error'
      const bFail = b && (b.status === 'fail' || b.status === 'error')
      if (cFail && !bFail) newFailures.push({ suite: c.suite, classname: c.classname, name: c.name, failureMessage: c.failureMessage })
      if (!cFail && c.status !== 'skip' && bFail) fixed.push({ suite: c.suite, classname: c.classname, name: c.name })
      if (b && b.durationMs !== null && b.durationMs !== undefined && c.durationMs !== null && c.durationMs !== undefined) {
        const delta = c.durationMs - b.durationMs
        if (Math.abs(delta) >= 250 && b.durationMs > 0 && Math.abs(delta / b.durationMs * 100) >= 30) {
          const entry = { suite: c.suite, classname: c.classname, name: c.name, baseMs: b.durationMs, compareMs: c.durationMs, deltaMs: delta }
          if (delta > 0) slower.push(entry); else faster.push(entry)
        }
      }
    }
    slower.sort((a, b) => b.deltaMs - a.deltaMs)
    faster.sort((a, b) => a.deltaMs - b.deltaMs)

    return {
      base: { branch: q.base, runId: baseRun.id, score: baseRun.score, healthScore: baseRun.healthScore, criticals: baseRun.criticalIssues, createdAt: baseRun.createdAt, coveragePercent: computeCoverage(baseEndpoints) },
      compare: { branch: q.compare, runId: compareRun.id, score: compareRun.score, healthScore: compareRun.healthScore, criticals: compareRun.criticalIssues, createdAt: compareRun.createdAt, coveragePercent: computeCoverage(compareEndpoints) },
      scenarioChanges: {
        newFailures,
        fixed,
        slower,
        faster
      }
    }
  })

  app.get('/api/runs/:id/timing-changes', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) { reply.code(404); return { error: 'run not found' } }
    const [run] = await db.select().from(runs).where(eq(runs.id, id))
    if (!run) { reply.code(404); return { error: 'run not found' } }

    const current = await db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, id))
    if (current.length === 0) {
      return { slower: [], faster: [], previousRunId: null, note: 'no scenario results in this run' }
    }

    const prev = await findPreviousScenarios(run.projectId, run.createdAt)
    if (!prev) {
      return { slower: [], faster: [], previousRunId: null, note: 'no previous run with scenarios' }
    }
    const previousRunId = prev.runId
    const prevScenarios = prev.scenarios

    const DELTA_PERCENT_THRESHOLD = 30
    const DELTA_ABS_MS_THRESHOLD = 250

    const keyOf = (s: { suite: string; classname: string | null; name: string }) =>
      `${s.suite}::${s.classname ?? ''}::${s.name}`
    const prevByKey = new Map<string, typeof prevScenarios[number]>()
    for (const s of prevScenarios) prevByKey.set(keyOf(s), s)

    const slower: Array<{ suite: string; classname: string | null; name: string; previousMs: number; currentMs: number; deltaMs: number; deltaPercent: number }> = []
    const faster: Array<{ suite: string; classname: string | null; name: string; previousMs: number; currentMs: number; deltaMs: number; deltaPercent: number }> = []

    for (const c of current) {
      if (c.durationMs === null || c.durationMs === undefined) continue
      const prev = prevByKey.get(keyOf(c))
      if (!prev || prev.durationMs === null || prev.durationMs === undefined) continue
      if (prev.durationMs === 0) continue

      const deltaMs = c.durationMs - prev.durationMs
      const deltaPercent = Math.round((deltaMs / prev.durationMs) * 100)
      if (Math.abs(deltaMs) < DELTA_ABS_MS_THRESHOLD) continue
      if (Math.abs(deltaPercent) < DELTA_PERCENT_THRESHOLD) continue

      const entry = {
        suite: c.suite,
        classname: c.classname,
        name: c.name,
        previousMs: prev.durationMs,
        currentMs: c.durationMs,
        deltaMs,
        deltaPercent
      }
      if (deltaMs > 0) slower.push(entry)
      else faster.push(entry)
    }

    slower.sort((a, b) => b.deltaMs - a.deltaMs)
    faster.sort((a, b) => a.deltaMs - b.deltaMs)

    return {
      slower,
      faster,
      previousRunId,
      thresholds: { deltaPercent: DELTA_PERCENT_THRESHOLD, deltaAbsMs: DELTA_ABS_MS_THRESHOLD }
    }
  })

  app.post('/api/projects/:slug/coverage-targets', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const parsed = coverageTargetsSchema.safeParse(req.body)
    if (!parsed.success) { reply.code(400); return { error: 'invalid payload', details: parsed.error.flatten() } }

    const project = await upsertProjectBySlug(slug)

    // Deduplicate within this upload before atomic ON CONFLICT DO NOTHING inserts
    const seen = new Set<string>()
    const deduped = parsed.data.targets.filter(t => {
      const key = `${t.verb.toUpperCase()} ${t.path}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })

    let inserted = 0
    for (const batch of chunked(deduped)) {
      const rows = await db.insert(coverageTargets).values(batch.map(t => ({
        projectId: project.id,
        verb: t.verb.toUpperCase(),
        path: t.path,
        operationId: t.operationId,
        summary: t.summary,
        domain: t.domain,
        source: parsed.data.source ?? 'manual'
      }))).onConflictDoNothing({
        target: [coverageTargets.projectId, coverageTargets.verb, coverageTargets.path]
      }).returning({ id: coverageTargets.id })
      inserted += rows.length
    }

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(coverageTargets)
      .where(eq(coverageTargets.projectId, project.id))
    reply.code(201)
    return { inserted, total }
  })

  app.get('/api/projects/:slug/coverage-history', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const targets = await db
      .select({ verb: coverageTargets.verb, path: coverageTargets.path, domain: coverageTargets.domain, summary: coverageTargets.summary })
      .from(coverageTargets)
      .where(eq(coverageTargets.projectId, project.id))
    if (targets.length === 0) return { history: [], targetCount: 0 }

    const targetIndex = indexTargets(targets)

    const endpointRows = await db
      .select({
        runId: runEndpoints.runId,
        verb: runEndpoints.verb,
        path: runEndpoints.path,
        createdAt: runs.createdAt
      })
      .from(runEndpoints)
      .innerJoin(runs, eq(runEndpoints.runId, runs.id))
      .where(inArray(runs.id, recentRunIds(project.id)))
      .orderBy(runs.createdAt)

    const byRun = new Map<string, { createdAt: string; calls: Array<{ verb: string; path: string }> }>()
    for (const r of endpointRows) {
      const createdAt = r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt)
      const bucket = byRun.get(r.runId) ?? { createdAt, calls: [] }
      bucket.calls.push({ verb: r.verb, path: r.path })
      byRun.set(r.runId, bucket)
    }

    const sortedRuns = Array.from(byRun.entries())
      .map(([runId, v]) => ({ runId, ...v }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))

    const history: Array<{
      runId: string
      createdAt: string
      totalCovered: number
      totalTargets: number
      gained: Array<{ verb: string; path: string; domain: string | null; summary: string | null }>
      lost: Array<{ verb: string; path: string; domain: string | null; summary: string | null }>
    }> = []

    let prevCovered = new Set<typeof targets[number]>()
    for (const r of sortedRuns) {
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
  })

  app.get('/api/projects/:slug/coverage-trend', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const targets = await db
      .select({ verb: coverageTargets.verb, path: coverageTargets.path })
      .from(coverageTargets)
      .where(eq(coverageTargets.projectId, project.id))

    if (targets.length === 0) return { trend: [] }

    const endpointRows = await db
      .select({
        runId: runEndpoints.runId,
        verb: runEndpoints.verb,
        path: runEndpoints.path,
        createdAt: runs.createdAt
      })
      .from(runEndpoints)
      .innerJoin(runs, eq(runEndpoints.runId, runs.id))
      .where(inArray(runs.id, recentRunIds(project.id)))
      .orderBy(runs.createdAt)

    const byRun = new Map<string, { createdAt: string; calls: Array<{ verb: string; path: string }> }>()
    for (const r of endpointRows) {
      const createdAt = r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt)
      const bucket = byRun.get(r.runId) ?? { createdAt, calls: [] }
      bucket.calls.push({ verb: r.verb, path: r.path })
      byRun.set(r.runId, bucket)
    }

    const targetIndex = indexTargets(targets)
    const trend = Array.from(byRun.entries()).map(([runId, { createdAt, calls }]) => {
      const coveredCount = targetIndex.covered(calls).size
      return {
        runId,
        createdAt,
        covered: coveredCount,
        total: targets.length,
        coveragePercent: Math.round((coveredCount / targets.length) * 100)
      }
    })

    trend.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    return { trend }
  })

  app.get('/api/projects/:slug/coverage', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const targets = await db
      .select()
      .from(coverageTargets)
      .where(eq(coverageTargets.projectId, project.id))

    const coveredRows = await db
      .selectDistinct({
        verb: runEndpoints.verb,
        path: runEndpoints.path
      })
      .from(runEndpoints)
      .where(inArray(runEndpoints.runId, recentRunIds(project.id)))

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
  })

  app.get('/api/runs/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) { reply.code(404); return { error: 'run not found' } }
    const [run] = await db
      .select({
        id: runs.id,
        projectId: runs.projectId,
        projectSlug: projects.slug,
        projectName: projects.name,
        commitSha: runs.commitSha,
        branch: runs.branch,
        score: runs.score,
        totalIssues: runs.totalIssues,
        criticalIssues: runs.criticalIssues,
        filesScanned: runs.filesScanned,
        createdAt: runs.createdAt
      })
      .from(runs)
      .innerJoin(projects, eq(runs.projectId, projects.id))
      .where(eq(runs.id, id))

    if (!run) {
      reply.code(404)
      return { error: 'run not found' }
    }

    const rows = await db
      .select({
        file: issues.file,
        line: issues.line,
        rule: issues.rule,
        severity: issues.severity,
        message: issues.message,
        fingerprint: issues.fingerprint
      })
      .from(issues)
      .where(eq(issues.runId, id))
      .orderBy(issues.severity, issues.file, issues.line)

    const fingerprints = Array.from(new Set(rows.map(r => r.fingerprint).filter((v): v is string => !!v)))
    const projectIgnoreSet = new Set<string>()
    for (const batch of chunked(fingerprints)) {
      const ignoreRows = await db
        .select({ fingerprint: ignores.fingerprint })
        .from(ignores)
        .where(and(eq(ignores.projectId, run.projectId), inArray(ignores.fingerprint, batch)))
      for (const ig of ignoreRows) projectIgnoreSet.add(ig.fingerprint)
    }

    const enriched = rows.map(r => ({
      ...r,
      isIgnored: !!(r.fingerprint && projectIgnoreSet.has(r.fingerprint))
    }))

    return { run, issues: enriched }
  })

  app.get('/api/runs', async (req, reply) => {
    const parsed = z.object({
      project: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(20)
    }).safeParse(req.query)
    if (!parsed.success) { reply.code(400); return { error: 'invalid query' } }
    const query = parsed.data

    const where = query.project
      ? and(eq(projects.slug, query.project))
      : undefined

    const rows = await db
      .select({
        id: runs.id,
        projectSlug: projects.slug,
        commitSha: runs.commitSha,
        branch: runs.branch,
        score: runs.score,
        totalIssues: runs.totalIssues,
        criticalIssues: runs.criticalIssues,
        filesScanned: runs.filesScanned,
        createdAt: runs.createdAt
      })
      .from(runs)
      .innerJoin(projects, eq(runs.projectId, projects.id))
      .where(where)
      .orderBy(desc(runs.createdAt))
      .limit(query.limit)

    return { runs: rows }
  })

  app.get('/api/projects/:slug/ignores', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const rows = await db
      .select()
      .from(ignores)
      .where(eq(ignores.projectId, project.id))
      .orderBy(desc(ignores.createdAt))
    return { ignores: rows }
  })

  app.post('/api/projects/:slug/ignores', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const parsed = addIgnoreSchema.safeParse(req.body)
    if (!parsed.success) { reply.code(400); return { error: 'invalid payload', details: parsed.error.flatten() } }

    const [inserted] = await db
      .insert(ignores)
      .values({
        projectId: project.id,
        fingerprint: parsed.data.fingerprint,
        rule: parsed.data.rule,
        file: parsed.data.file,
        line: parsed.data.line,
        reason: parsed.data.reason
      })
      .onConflictDoNothing({ target: [ignores.projectId, ignores.fingerprint] })
      .returning()

    if (!inserted) {
      const [existing] = await db
        .select()
        .from(ignores)
        .where(and(eq(ignores.projectId, project.id), eq(ignores.fingerprint, parsed.data.fingerprint)))
      return { ignore: existing, created: false }
    }

    reply.code(201)
    return { ignore: inserted, created: true }
  })

  app.delete('/api/projects/:slug/ignores/:fingerprint', async (req, reply) => {
    const { slug, fingerprint } = req.params as { slug: string; fingerprint: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    await db
      .delete(ignores)
      .where(and(eq(ignores.projectId, project.id), eq(ignores.fingerprint, fingerprint)))

    reply.code(204)
    return null
  })
}

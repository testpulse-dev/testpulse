import type { FastifyInstance } from 'fastify'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { ignores, issues, projects, runs, scenarioRuns } from '../db/schema.js'
import { loadCli } from '../cli-modules.js'
import { requireAuth } from '../gate.js'
import { isUuid } from '../ids.js'
import { storeRun } from '../db/store-run.js'
import { chunked } from '../db/chunks.js'
import { intParam } from '../stats.js'
import { SLUG_RE, upsertProjectBySlug } from '../services/projects.js'
import { computeHealthForRun } from '../services/health.js'
import { fireSlackWebhookIfNeeded } from '../services/digest.js'
import { trackBackgroundTask } from '../background.js'
import {
  TIMING_DELTA_ABS_MS_THRESHOLD,
  TIMING_DELTA_PERCENT_THRESHOLD,
  diffScenarioStatuses,
  diffScenarioTimings,
  findPreviousScenarios
} from '../services/scenarios.js'

export const intakeSchema = z.object({
  projectSlug: z.string().min(1).max(100).regex(SLUG_RE),
  projectName: z.string().min(1).max(200).optional(),
  commitSha: z.string().max(100).optional(),
  branch: z.string().max(200).optional(),
  score: z.number().int().min(0).max(100),
  filesScanned: z.number().int().min(0).max(1_000_000),
  issues: z.array(z.object({
    file: z.string().max(1024),
    line: z.number().int().min(0).max(10_000_000),
    rule: z.string().max(128),
    severity: z.enum(['critical', 'warning', 'info']),
    message: z.string().max(4000),
    fingerprint: z.string().max(128).optional(),
    scenarioName: z.string().max(500).optional()
  })).max(20_000),
  endpoints: z.array(z.object({
    verb: z.string().min(1).max(20),
    path: z.string().min(1).max(1000),
    file: z.string().max(1024).optional(),
    line: z.number().int().min(0).max(10_000_000).optional(),
    scenarioName: z.string().max(500).optional(),
    via: z.enum(['direct', 'helper']).optional()
  })).max(10_000).optional(),
  scenarioResults: z.array(z.object({
    suite: z.string().max(500),
    name: z.string().max(500),
    classname: z.string().max(500).nullable().optional(),
    status: z.enum(['pass', 'fail', 'skip', 'error']),
    durationMs: z.number().int().min(0).max(86_400_000).nullable().optional(),
    failureMessage: z.string().max(4000).nullable().optional(),
    failureDetail: z.string().max(16_000).nullable().optional()
  })).max(20_000).optional()
})

export interface RunsDeps {
  upsertProject?: typeof upsertProjectBySlug
  storeRun?: typeof storeRun
  computeHealth?: typeof computeHealthForRun
  updateRunHealth?: (runId: string, healthScore: number) => Promise<void>
  fireSlackWebhook?: typeof fireSlackWebhookIfNeeded
  loadCliEngine?: typeof loadCli
}

export async function runsRoutes(app: FastifyInstance, opts: RunsDeps = {}) {
  app.addHook('preHandler', requireAuth)
  const upsertProject = opts.upsertProject ?? upsertProjectBySlug
  const persistRun = opts.storeRun ?? storeRun
  const computeHealth = opts.computeHealth ?? computeHealthForRun
  const updateRunHealth = opts.updateRunHealth ?? (async (runId: string, healthScore: number) => {
    await db.update(runs).set({ healthScore }).where(eq(runs.id, runId))
  })
  const fireSlackWebhook = opts.fireSlackWebhook ?? fireSlackWebhookIfNeeded
  const loadCliEngine = opts.loadCliEngine ?? loadCli

  app.post('/api/runs', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const parsed = intakeSchema.safeParse(req.body)
    if (!parsed.success) {
      reply.code(400)
      return { error: 'invalid payload', details: parsed.error.flatten() }
    }
    const body = parsed.data
    const { redactSecrets } = await loadCliEngine()
    const project = await upsertProject(body.projectSlug, body.projectName)
    const critical = body.issues.filter(i => i.severity === 'critical').length

    // Defense-in-depth redaction on intake so older CLI pushers cannot persist raw secrets into Postgres.
    const sanitizedIssues = body.issues.map(i => ({
      ...i,
      message: redactSecrets(i.message),
      scenarioName: i.scenarioName !== undefined ? redactSecrets(i.scenarioName) : undefined
    }))
    const sanitizedEndpoints = (body.endpoints ?? []).map(({ via: _via, ...e }) => ({
      ...e,
      path: redactSecrets(e.path),
      scenarioName: e.scenarioName !== undefined ? redactSecrets(e.scenarioName) : undefined
    }))
    const sanitizedScenarios = (body.scenarioResults ?? []).map(s => ({
      ...s,
      suite: redactSecrets(s.suite),
      name: redactSecrets(s.name),
      classname: s.classname ? redactSecrets(s.classname) : s.classname,
      failureMessage: s.failureMessage ? redactSecrets(s.failureMessage) : s.failureMessage,
      failureDetail: s.failureDetail ? redactSecrets(s.failureDetail) : s.failureDetail
    }))

    const run = await persistRun({
      run: {
        projectId: project.id,
        commitSha: body.commitSha,
        branch: body.branch,
        score: body.score,
        totalIssues: sanitizedIssues.length,
        criticalIssues: critical,
        filesScanned: body.filesScanned
      },
      issues: sanitizedIssues,
      endpoints: sanitizedEndpoints,
      scenarios: sanitizedScenarios
    })

    try {
      const runCreatedAt = run.createdAt instanceof Date ? run.createdAt : new Date(run.createdAt)
      const health = await computeHealth(project.id, run.id, runCreatedAt, run.score, critical)
      await updateRunHealth(run.id, health.score)
    } catch (err) {
      req.log.error({ err, runId: run.id }, 'health computation failed')
    }

    void trackBackgroundTask(
      fireSlackWebhook(project, run).catch(err => req.log.error({ err, runId: run.id }, 'slack webhook error'))
    )

    reply.code(201)
    return { runId: run.id, projectId: project.id, score: run.score }
  })

  app.get('/api/runs', async (req, reply) => {
    const parsed = z.object({
      project: z.string().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      offset: z.coerce.number().int().min(0).max(100_000).default(0)
    }).safeParse(req.query)
    if (!parsed.success) { reply.code(400); return { error: 'invalid query' } }
    const query = parsed.data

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
      .where(query.project ? eq(projects.slug, query.project) : undefined)
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(query.limit)
      .offset(query.offset)

    return { runs: rows }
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

    if (!run) { reply.code(404); return { error: 'run not found' } }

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

    return {
      run,
      issues: rows.map(r => ({
        ...r,
        isIgnored: !!(r.fingerprint && projectIgnoreSet.has(r.fingerprint))
      }))
    }
  })

  app.get('/api/runs/:id/scenarios', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!isUuid(id)) { reply.code(404); return { error: 'run not found' } }
    const q = (req.query ?? {}) as { limit?: string; offset?: string }
    const limit = intParam(q.limit, 1000, 1, 5000)
    const offset = intParam(q.offset, 0, 0, 1_000_000)

    const [rows, countRows] = await Promise.all([
      db.select().from(scenarioRuns).where(eq(scenarioRuns.runId, id)).orderBy(scenarioRuns.suite, scenarioRuns.name).limit(limit).offset(offset),
      db
        .select({ status: scenarioRuns.status, count: sql<number>`count(*)::int`.as('count') })
        .from(scenarioRuns)
        .where(eq(scenarioRuns.runId, id))
        .groupBy(scenarioRuns.status)
    ])

    const counts = { pass: 0, fail: 0, skip: 0, error: 0 }
    for (const c of countRows) {
      if (c.status in counts) counts[c.status as keyof typeof counts] = c.count
    }
    return { scenarios: rows, counts }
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

    const prev = await findPreviousScenarios(run.projectId, run.id)
    if (!prev) {
      return { newFailures: [], fixed: [], previousRunId: null, totalComparedAgainst: 0, note: 'no previous run with scenarios' }
    }

    const { newFailures, fixed } = diffScenarioStatuses(prev.scenarios, current)
    return {
      newFailures,
      fixed,
      previousRunId: prev.runId,
      totalComparedAgainst: prev.scenarios.length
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

    const prev = await findPreviousScenarios(run.projectId, run.id)
    if (!prev) {
      return { slower: [], faster: [], previousRunId: null, note: 'no previous run with scenarios' }
    }

    const { slower, faster } = diffScenarioTimings(prev.scenarios, current)
    return {
      slower,
      faster,
      previousRunId: prev.runId,
      thresholds: {
        deltaPercent: TIMING_DELTA_PERCENT_THRESHOLD,
        deltaAbsMs: TIMING_DELTA_ABS_MS_THRESHOLD
      }
    }
  })
}

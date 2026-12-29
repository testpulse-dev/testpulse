import type { FastifyInstance } from 'fastify'
import { requireAuth } from '../gate.js'
import { intParam } from '../stats.js'
import { findProjectBySlug, isValidSlug, upsertProjectBySlug } from '../services/projects.js'
import {
  coverageTargetsSchema,
  getCoverageHistory,
  getCoverageReport,
  getCoverageTrend,
  upsertCoverageTargets
} from '../services/coverage.js'

export async function coverageRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)

  app.post('/api/projects/:slug/coverage-targets', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const { slug } = req.params as { slug: string }
    if (!isValidSlug(slug)) { reply.code(400); return { error: 'invalid project slug' } }

    const parsed = coverageTargetsSchema.safeParse(req.body)
    if (!parsed.success) { reply.code(400); return { error: 'invalid payload', details: parsed.error.flatten() } }

    const project = await upsertProjectBySlug(slug)
    const result = await upsertCoverageTargets(project.id, parsed.data.source ?? 'manual', parsed.data.targets)
    reply.code(201)
    return result
  })

  app.get('/api/projects/:slug/coverage-history', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const q = (req.query ?? {}) as { limit?: string; offset?: string }
    const limit = intParam(q.limit, 200, 1, 500)
    const offset = intParam(q.offset, 0, 0, 1_000_000)

    const result = await getCoverageHistory(project.id)
    return {
      history: result.history.slice(offset, offset + limit),
      targetCount: result.targetCount
    }
  })

  app.get('/api/projects/:slug/coverage-trend', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    return getCoverageTrend(project.id)
  })

  app.get('/api/projects/:slug/coverage', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    return getCoverageReport(project.id)
  })
}

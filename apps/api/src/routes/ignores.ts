import type { FastifyInstance } from 'fastify'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { ignores } from '../db/schema.js'
import { requireAdmin, requireAuth } from '../gate.js'
import { findProjectBySlug } from '../services/projects.js'

const addIgnoreSchema = z.object({
  fingerprint: z.string().min(6).max(64),
  rule: z.string().max(128).optional(),
  file: z.string().max(1024).optional(),
  line: z.number().int().min(0).max(10_000_000).optional(),
  reason: z.string().max(500).optional()
})

const IGNORES_LIST_LIMIT = 1000

export function buildListIgnoresQuery(projectId: string, limit = IGNORES_LIST_LIMIT) {
  return db
    .select()
    .from(ignores)
    .where(eq(ignores.projectId, projectId))
    .orderBy(desc(ignores.createdAt))
    .limit(limit)
}

export async function ignoresRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)

  app.get('/api/projects/:slug/ignores', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await findProjectBySlug(slug)
    if (!project) { reply.code(404); return { error: 'project not found' } }

    const rows = await buildListIgnoresQuery(project.id)
    return { ignores: rows }
  })

  app.post('/api/projects/:slug/ignores', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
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
    if (!requireAdmin(req, reply)) return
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

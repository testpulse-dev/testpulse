import type { FastifyInstance } from 'fastify'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { projectDocs } from '../db/schema.js'
import { requireAdmin, requireAuth } from '../gate.js'
import { isUuid } from '../ids.js'
import { findProjectBySlug, isValidSlug, upsertProjectBySlug } from '../services/projects.js'

export const docsSchema = z.object({
  filename: z.string().min(1).max(500),
  contentText: z.string().min(1).max(5_000_000),
  chunks: z.array(z.object({
    index: z.number().int().min(0).max(100_000),
    heading: z.string().max(500).nullable(),
    text: z.string().max(200_000)
  })).max(5_000),
  /** Accepted for backward compatibility with older clients; ignored in favor of contentText.length. */
  charCount: z.number().int().min(0).optional(),
  source: z.string().max(100).default('upload')
})

export function buildDocValues(projectId: string, data: z.infer<typeof docsSchema>) {
  return {
    projectId,
    filename: data.filename,
    contentText: data.contentText,
    chunks: data.chunks,
    charCount: data.contentText.length,
    source: data.source
  }
}

export async function docsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)

  app.post('/api/projects/:slug/docs', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const { slug } = req.params as { slug: string }
    if (!isValidSlug(slug)) { reply.code(400); return { error: 'invalid project slug' } }

    const body = docsSchema.safeParse(req.body)
    if (!body.success) { reply.code(400); return { error: 'invalid', details: body.error.flatten() } }

    const normFilename = body.data.filename.trim().toLowerCase()
    const normSource = body.data.source.trim().toLowerCase()
    if (
      req.auth?.kind !== 'admin' &&
      (normFilename === '[codebase-rules]' || normSource === 'codebase-scan-extract')
    ) {
      reply.code(403)
      return { error: 'This document is reserved for admin codebase extraction' }
    }

    const project = await upsertProjectBySlug(slug)
    const values = buildDocValues(project.id, body.data)

    const [row] = await db
      .insert(projectDocs)
      .values(values)
      .onConflictDoUpdate({
        target: [projectDocs.projectId, projectDocs.filename],
        set: {
          contentText: values.contentText,
          chunks: values.chunks,
          charCount: values.charCount,
          source: values.source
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
      .select({
        id: projectDocs.id,
        filename: projectDocs.filename,
        charCount: projectDocs.charCount,
        source: projectDocs.source,
        createdAt: projectDocs.createdAt
      })
      .from(projectDocs)
      .where(eq(projectDocs.projectId, project.id))
      .orderBy(projectDocs.filename)

    return { docs: rows }
  })

  app.delete('/api/projects/:slug/docs/:docId', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const { slug, docId } = req.params as { slug: string; docId: string }
    const project = await findProjectBySlug(slug)
    if (!project || !isUuid(docId)) { reply.code(404); return { error: 'not found' } }

    // Scoped to the project in the URL: that is the project the caller was authorized for.
    const deleted = await db
      .delete(projectDocs)
      .where(and(eq(projectDocs.id, docId), eq(projectDocs.projectId, project.id)))
      .returning({ id: projectDocs.id })
    if (deleted.length === 0) { reply.code(404); return { error: 'not found' } }
    reply.code(200)
    return { deleted: docId }
  })
}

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

const DOC_LIST_LIMIT = 500
export const MAX_PROJECT_DOCS = 500
export const ADMIN_OWNED_DOC_SOURCES = new Set([
  'codebase-scan-extract',
  'repo-scan',
  'admin',
  'manual'
])

export function buildCountDocsQuery(projectId: string) {
  return db
    .select({ count: sql<number>`count(*)::int` })
    .from(projectDocs)
    .where(eq(projectDocs.projectId, projectId))
}

const stripInvisible = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]+/gu, '').trim().toLowerCase()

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

export function buildListDocsQuery(projectId: string, limit = DOC_LIST_LIMIT) {
  return db
    .select({
      id: projectDocs.id,
      filename: projectDocs.filename,
      charCount: projectDocs.charCount,
      source: projectDocs.source,
      createdAt: projectDocs.createdAt
    })
    .from(projectDocs)
    .where(eq(projectDocs.projectId, projectId))
    .orderBy(projectDocs.filename)
    .limit(limit)
}

export function buildUpsertDocQuery(values: ReturnType<typeof buildDocValues>, allowAdminOverwrite = false) {
  return db
    .insert(projectDocs)
    .values(values)
    .onConflictDoUpdate({
      target: [projectDocs.projectId, projectDocs.filename],
      set: {
        contentText: values.contentText,
        chunks: values.chunks,
        charCount: values.charCount,
        source: values.source
      },
      ...(allowAdminOverwrite
        ? {}
        : {
            setWhere: sql`lower(btrim(${projectDocs.source})) not in ('codebase-scan-extract', 'repo-scan', 'admin', 'manual')`
          })
    })
    .returning({ id: projectDocs.id, inserted: sql<boolean>`(xmax = 0)` })
}

export interface DocsDeps {
  upsertProject?: typeof upsertProjectBySlug
  findProject?: typeof findProjectBySlug
  findExistingDocSource?: (projectId: string, filename: string) => Promise<string | null>
  countProjectDocs?: (projectId: string) => Promise<number>
  upsertDoc?: (values: ReturnType<typeof buildDocValues>, allowAdminOverwrite?: boolean) => Promise<{ id: string; inserted: boolean } | undefined>
}

export async function docsRoutes(app: FastifyInstance, opts: DocsDeps = {}) {
  app.addHook('preHandler', requireAuth)
  const upsertProject = opts.upsertProject ?? upsertProjectBySlug
  const lookupProject = opts.findProject ?? findProjectBySlug
  const findExistingDocSource = opts.findExistingDocSource ?? (async (projectId: string, filename: string) => {
    const [existing] = await db
      .select({ source: projectDocs.source })
      .from(projectDocs)
      .where(and(eq(projectDocs.projectId, projectId), eq(projectDocs.filename, filename)))
      .limit(1)
    return existing?.source ?? null
  })
  const countProjectDocs = opts.countProjectDocs ?? (opts.upsertDoc
    ? async () => 0
    : async (projectId: string) => {
        const [row] = await buildCountDocsQuery(projectId)
        return row?.count ?? 0
      })
  const upsertDoc = opts.upsertDoc ?? (async (values: ReturnType<typeof buildDocValues>, allowAdminOverwrite = false) => {
    const [row] = await buildUpsertDocQuery(values, allowAdminOverwrite)
    return row
  })

  app.post('/api/projects/:slug/docs', { bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const { slug } = req.params as { slug: string }
    if (!isValidSlug(slug)) { reply.code(400); return { error: 'invalid project slug' } }

    const body = docsSchema.safeParse(req.body)
    if (!body.success) { reply.code(400); return { error: 'invalid', details: body.error.flatten() } }

    const isAdmin = req.auth?.kind === 'admin'
    const normFilename = stripInvisible(body.data.filename)
    const normSource = stripInvisible(body.data.source)
    if (
      !isAdmin &&
      (normFilename === '[codebase-rules]' || ADMIN_OWNED_DOC_SOURCES.has(normSource))
    ) {
      reply.code(403)
      return { error: 'This document is reserved for admin codebase extraction' }
    }

    const project = await upsertProject(slug)
    const existingSource = await findExistingDocSource(project.id, body.data.filename)
    if (!isAdmin && existingSource !== null && ADMIN_OWNED_DOC_SOURCES.has(stripInvisible(existingSource))) {
      reply.code(403)
      return { error: 'Project tokens cannot overwrite admin-managed documents' }
    }
    if (existingSource === null) {
      const totalDocs = await countProjectDocs(project.id)
      if (totalDocs >= MAX_PROJECT_DOCS) {
        reply.code(409)
        return { error: `Project document limit reached (${MAX_PROJECT_DOCS})` }
      }
    }

    // Admin uploads with default/unspecified source are stored as 'admin' so CI project tokens cannot overwrite them.
    const effectiveSource = isAdmin && (normSource === '' || normSource === 'upload')
      ? 'admin'
      : body.data.source
    const values = buildDocValues(project.id, { ...body.data, source: effectiveSource })
    const row = await upsertDoc(values, isAdmin)
    if (!row) {
      reply.code(403)
      return { error: 'Project tokens cannot overwrite admin-managed documents' }
    }

    if (row.inserted) {
      reply.code(201)
      return { created: true, id: row.id }
    }
    return { updated: true, id: row.id }
  })

  app.get('/api/projects/:slug/docs', async (req, reply) => {
    const { slug } = req.params as { slug: string }
    const project = await lookupProject(slug)
    if (!project) { reply.code(404); return { error: 'not found' } }

    const rows = await buildListDocsQuery(project.id)

    return { docs: rows }
  })

  app.delete('/api/projects/:slug/docs/:docId', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const { slug, docId } = req.params as { slug: string; docId: string }
    const project = await lookupProject(slug)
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

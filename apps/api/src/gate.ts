import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import { db } from './db/index.js'
import { apiTokens, projects, runs } from './db/schema.js'
import { hashToken } from './auth.js'
import { sessions } from './session.js'
import { isUuid } from './ids.js'

export type AuthContext =
  | { kind: 'admin' }
  | { kind: 'token'; slug: string }
  | { kind: 'demo'; slug?: string }

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext
  }
}

/** Routes reachable without credentials. Login itself is protected by the failure limiter. */
const PUBLIC = new Set(['/api/admin/session', '/api/admin/login'])

/** Explicit fail-closed GET/HEAD allowlist when DEMO_READ_ONLY=true (plus /api/admin/session). */
export const DEMO_ALLOWED_GET_ROUTES = new Set([
  '/api/projects',
  '/api/runs',
  '/api/runs/:id',
  '/api/runs/:id/scenarios',
  '/api/runs/:id/regressions',
  '/api/runs/:id/timing-changes',
  '/api/projects/:slug/health',
  '/api/projects/:slug/health-trend',
  '/api/projects/:slug/flaky',
  '/api/projects/:slug/slowest',
  '/api/projects/:slug/coverage',
  '/api/projects/:slug/coverage-history',
  '/api/projects/:slug/coverage-trend',
  '/api/projects/:slug/branches',
  '/api/projects/:slug/branch-comparison',
  '/api/projects/:slug/digest',
  '/api/projects/:slug/ignores',
  '/api/projects/:slug/docs',
  '/api/projects/:slug/gap-suggestions'
])

export const DEFAULT_DEMO_PROJECT_SLUG = 'demo-acme-bank'

/**
 * Resolves the project slug demo mode is scoped to.
 * Defaults fail-closed to 'demo-acme-bank' when unset/blank unless DEMO_ALLOW_ALL_PROJECTS === 'true'.
 */
export function resolveDemoProjectSlug(
  override?: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const raw = override !== undefined ? override : env.DEMO_PROJECT_SLUG
  const trimmed = raw?.trim()
  if (trimmed) return trimmed
  if (env.DEMO_ALLOW_ALL_PROJECTS === 'true') return undefined
  return DEFAULT_DEMO_PROJECT_SLUG
}

function isDemoScopedRoute(route: string): boolean {
  return route.startsWith('/api/projects/:slug') || route === '/api/runs' || route.startsWith('/api/runs/')
}

/** Routes a project token must never reach, even for its own project. `route` is the matched pattern. */
function adminOnly(method: string, route: string): boolean {
  if (route.startsWith('/api/admin/')) return true
  if (route === '/api/projects') return true // lists every project
  if (route === '/api/projects/:slug' && method !== 'GET') return true // rename / Slack webhook
  if (route === '/api/projects/:slug/repo' || route === '/api/projects/:slug/scan') return true // repo credentials, server-side clone
  if (route === '/api/projects/:slug/codebase-scan') return true // LLM extraction over source code
  if (route === '/api/projects/:slug/gap-analyze') return true // burns LLM credits
  if (route === '/api/projects/:slug/digest/send') return true // outbound Slack message
  if (
    (route === '/api/projects/:slug/ignores' || route === '/api/projects/:slug/ignores/:fingerprint') &&
    method !== 'GET' &&
    method !== 'HEAD'
  ) return true // mutating ignore rules requires admin session
  if (route === '/api/projects/:slug/docs/:docId' && method === 'DELETE') return true // deleting docs requires admin session
  return false
}

/**
 * The pattern of the route the router actually matched, e.g. `/api/projects/:slug`. Every access decision is made on
 * this, never on `req.url`: the router percent-decodes the path and accepts absolute-form targets, so the raw URL
 * can be spelled many ways that reach the same handler. Undefined when no route matched (the request ends in a 404).
 */
function matchedRoute(req: FastifyRequest): string | undefined {
  return req.routeOptions.url
}

export interface GateDeps {
  /** Resolve a bearer token to its project slug (default: database lookup). */
  tokenSlug: (rawToken: string) => Promise<string | null>
  /** Resolve a run id to its project slug (default: database lookup). */
  runSlug: (runId: string) => Promise<string | null>
  /** Local development escape hatch. Refused in production. */
  insecureNoAuth: boolean
  /** Public read-only demo mode override (defaults to process.env.DEMO_READ_ONLY === 'true' per request). */
  demoReadOnly?: boolean
  /** Optional demo project slug scope override (defaults to process.env.DEMO_PROJECT_SLUG per request). */
  demoProjectSlug?: string
}

/** Throttled update query for api_tokens.last_used_at (writes at most once every 5 minutes per token). */
export function buildTokenTouchQuery(tokenId: string) {
  return db
    .update(apiTokens)
    .set({ lastUsedAt: sql`NOW()` })
    .where(and(
      eq(apiTokens.id, tokenId),
      or(isNull(apiTokens.lastUsedAt), sql`${apiTokens.lastUsedAt} < NOW() - INTERVAL '5 minutes'`)
    ))
}

export const defaultDeps: GateDeps = {
  async tokenSlug(raw) {
    const [row] = await db
      .select({ slug: projects.slug, id: apiTokens.id })
      .from(apiTokens)
      .innerJoin(projects, eq(apiTokens.projectId, projects.id))
      .where(eq(apiTokens.tokenHash, hashToken(raw)))
    if (!row) return null
    buildTokenTouchQuery(row.id).catch(() => {})
    return row.slug
  },
  async runSlug(runId) {
    if (!isUuid(runId)) return null
    const [row] = await db
      .select({ slug: projects.slug })
      .from(runs)
      .innerJoin(projects, eq(runs.projectId, projects.id))
      .where(eq(runs.id, runId))
    return row?.slug ?? null
  },
  insecureNoAuth: process.env.TESTPULSE_INSECURE_NO_AUTH === 'true' && process.env.NODE_ENV !== 'production'
}

function deny(reply: FastifyReply, code: number, error: string) {
  return reply.code(code).send({ error })
}

/** Slug a token-authenticated request is about, when it can be known before the body is parsed. */
async function requestSlug(req: FastifyRequest, route: string, deps: GateDeps): Promise<string | null | undefined> {
  const params = (req.params ?? {}) as Record<string, string | undefined>
  if (params.slug) return params.slug
  if (route === '/api/runs' && (req.method === 'GET' || req.method === 'HEAD')) return (req.query as { project?: string })?.project ?? null
  if (route === '/api/runs' && req.method === 'POST') return undefined // slug is in the body; checked in preHandler
  if (params.id && route.startsWith('/api/runs/')) return deps.runSlug(params.id)
  return null
}

export function registerAuthGate(app: FastifyInstance, deps: GateDeps = defaultDeps): void {
  if (deps.insecureNoAuth && !(deps.demoReadOnly ?? (process.env.DEMO_READ_ONLY === 'true'))) {
    app.log.warn('TESTPULSE_INSECURE_NO_AUTH is set: ALL API AUTHENTICATION IS DISABLED (development only)')
  }

  app.addHook('onRequest', async (req, reply) => {
    const route = matchedRoute(req)
    const demoReadOnly = deps.demoReadOnly ?? (process.env.DEMO_READ_ONLY === 'true')
    if (!route?.startsWith('/api/')) {
      // Fail closed on any mutating method in public demo mode (including unmatched /api/* write paths).
      if (demoReadOnly && req.method !== 'GET' && req.method !== 'HEAD') {
        return deny(reply, 403, 'Demo mode is read-only')
      }
      return
    }

    if (demoReadOnly) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return deny(reply, 403, 'Demo mode is read-only')
      }
      if (route !== '/api/admin/session' && !DEMO_ALLOWED_GET_ROUTES.has(route)) {
        return deny(reply, 403, 'This endpoint is disabled in demo mode')
      }
      const demoSlug = resolveDemoProjectSlug(deps.demoProjectSlug)
      if (demoSlug && isDemoScopedRoute(route)) {
        const wanted = await requestSlug(req, route, deps)
        if (wanted !== undefined && wanted !== demoSlug) {
          return deny(reply, 403, 'Demo mode is scoped to a single project')
        }
      }
      req.auth = { kind: 'demo', slug: demoSlug }
      return
    }

    if (deps.insecureNoAuth) { req.auth = { kind: 'admin' }; return }
    if (PUBLIC.has(route)) return

    if (!process.env.ADMIN_PASSWORD) {
      return deny(reply, 503, 'ADMIN_PASSWORD is not configured; the API refuses all requests until it is set')
    }

    const header = req.headers.authorization
    if (!header || !header.startsWith('Bearer ')) return deny(reply, 401, 'Authentication required')
    const raw = header.slice(7).trim()

    if (sessions.isSessionToken(raw)) {
      if (!sessions.validate(raw)) return deny(reply, 401, 'Session expired — log in again')
      req.auth = { kind: 'admin' }
      return
    }

    const slug = await deps.tokenSlug(raw)
    if (!slug) return deny(reply, 403, 'Invalid API token')
    if (adminOnly(req.method, route)) return deny(reply, 403, 'This endpoint requires an admin session')

    const wanted = await requestSlug(req, route, deps)
    if (wanted !== undefined && wanted !== slug) return deny(reply, 403, 'Token is not valid for this project')
    req.auth = { kind: 'token', slug }
  })

  // POST /api/runs carries its project in the body, which exists only after parsing.
  app.addHook('preHandler', async (req, reply) => {
    if (req.auth?.kind !== 'token') return
    if (matchedRoute(req) === '/api/runs' && req.method === 'POST') {
      const slug = (req.body as { projectSlug?: string } | undefined)?.projectSlug
      if (slug !== req.auth.slug) return deny(reply, 403, 'Token is not valid for this project')
    }
  })
}

/** Second line of defence for plugins whose routes serve project tokens as well as admins. */
export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  if (!req.auth) return deny(reply, 401, 'Authentication required')
}

export function requireAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.auth?.kind === 'admin') return true
  reply.code(403).send({ error: 'Admin session required' })
  return false
}

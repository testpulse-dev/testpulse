import Fastify, { type FastifyInstance } from 'fastify'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import { projectsRoutes } from './routes/projects.js'
import { runsRoutes } from './routes/runs.js'
import { analyticsRoutes } from './routes/analytics.js'
import { coverageRoutes } from './routes/coverage.js'
import { docsRoutes } from './routes/docs.js'
import { ignoresRoutes } from './routes/ignores.js'
import { gapsRoutes } from './routes/gaps.js'
import { adminRoutes } from './routes/admin.js'
import { scanRoutes } from './routes/scan.js'
import { mfaRoutes } from './routes/mfa.js'
import { sessionRoutes } from './routes/session.js'
import { registerAuthGate } from './gate.js'
import { trustProxyOption } from './proxy.js'
import { isStaticDisabledValue, registerStaticFrontend, resolveStaticDir } from './static.js'

/** Builds the Fastify app without migrating the database or listening, so tests can drive it with `inject`. */
export async function buildApp(opts: { logger?: boolean; staticDir?: string | false } = {}): Promise<FastifyInstance> {
  // Default body limit is small; ingest endpoints that need more raise it per route.
  // trustProxy is opt-in: behind a reverse proxy (Railway, nginx) set TRUST_PROXY so rate limits and
  // login lockouts key on the real client address instead of the proxy's. See proxy.ts.
  const app = Fastify({
    logger: opts.logger === false ? false : { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] },
    bodyLimit: 1024 * 1024,
    trustProxy: trustProxyOption(process.env.TRUST_PROXY)
  })

  // Same-origin only unless CORS_ORIGIN lists the dashboard origin(s). Credentials are bearer headers, not cookies.
  const allowedOrigins = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map(s => s.trim()).filter(Boolean)
    : false

  await app.register(cors, { origin: allowedOrigins })
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"]
      }
    }
  })
  await app.register(rateLimit, {
    max: 200,
    timeWindow: '1 minute'
  })

  app.get('/health', { config: { rateLimit: false } }, async () => ({ status: 'ok' }))

  app.addHook('onSend', async (req, reply, payload) => {
    const route = req.routeOptions.url
    const isApi =
      route === '/api' ||
      route?.startsWith('/api/') ||
      req.url === '/api' ||
      req.url.startsWith('/api/') ||
      req.url.startsWith('/api?')
    if (isApi && !reply.hasHeader('cache-control')) {
      reply.header('cache-control', 'no-store')
    }
    return payload
  })

  // Never leak internals (SQL, stack traces, file paths) to clients.
  app.setErrorHandler((error, req, reply) => {
    const err = error as { statusCode?: number; message?: string }
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500
    if (status === 500) req.log.error({ err: error }, 'unhandled error')
    reply.code(status).send({ error: status === 500 ? 'Internal server error' : (err.message ?? 'Bad request') })
  })

  // One gate in front of every /api route: admin session, or a project token scoped to its own project.
  registerAuthGate(app)

  await app.register(sessionRoutes)
  await app.register(projectsRoutes)
  await app.register(runsRoutes)
  await app.register(analyticsRoutes)
  await app.register(coverageRoutes)
  await app.register(docsRoutes)
  await app.register(ignoresRoutes)
  await app.register(gapsRoutes)
  await app.register(adminRoutes)
  await app.register(scanRoutes)
  await app.register(mfaRoutes)

  const staticDir = resolveStaticDir(opts.staticDir)
  if (staticDir) {
    registerStaticFrontend(app, staticDir)
  } else {
    if (
      opts.staticDir === undefined &&
      process.env.STATIC_DIR &&
      process.env.STATIC_DIR.trim() !== '' &&
      !isStaticDisabledValue(process.env.STATIC_DIR)
    ) {
      app.log.warn({ staticDir: process.env.STATIC_DIR }, 'STATIC_DIR is set but index.html was not found; static frontend disabled')
    }
    app.setNotFoundHandler(
      { preHandler: app.rateLimit() },
      async (_req, reply) => reply.code(404).send({ error: 'Not found' })
    )
  }

  return app
}

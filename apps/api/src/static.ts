import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Browser-compatible CSP for the built React/Vite dashboard served on the same origin.
 * API responses (/api/* and /health) keep Helmet's stricter `default-src 'none'` policy.
 */
export const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ')

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
}

const DISABLED_VALUES = new Set(['false', '0', 'off', 'none'])

export function isStaticDisabledValue(value: string): boolean {
  return DISABLED_VALUES.has(value.trim().toLowerCase())
}

/**
 * Resolves the directory containing the built dashboard (`index.html` + `assets/*`).
 * Priority:
 *  1. `explicit === false` -> disabled
 *  2. `explicit` string or `process.env.STATIC_DIR` -> explicit directory (or disabled if set to false/off/none/0)
 *  3. Auto-detect sibling `apps/web/dist` when built assets exist on disk
 */
export function resolveStaticDir(explicit?: string | false): string | null {
  if (explicit === false) return null

  const raw = explicit !== undefined ? explicit : process.env.STATIC_DIR
  if (raw !== undefined) {
    const trimmed = raw.trim()
    if (!trimmed || isStaticDisabledValue(trimmed)) return null
    const resolved = path.resolve(trimmed)
    if (!existsSync(path.join(resolved, 'index.html'))) return null
    return realpathSync(resolved)
  }

  const defaultCandidate = path.resolve(__dirname, '../../web/dist')
  if (existsSync(path.join(defaultCandidate, 'index.html'))) {
    return realpathSync(defaultCandidate)
  }
  return null
}

/** Extracts and percent-decodes the pathname, handling both origin-form and absolute-form targets. */
function decodeRequestPathname(rawUrl: string): string | null {
  if (rawUrl.includes('\0') || rawUrl.includes('\\')) return null
  let rawPath: string
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) {
    try {
      rawPath = new URL(rawUrl).pathname
    } catch {
      return null
    }
  } else {
    rawPath = rawUrl.split(/[?#]/, 1)[0] ?? ''
    if (!rawPath.startsWith('/')) return null
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  return decoded
}

function isReservedPath(decodedPath: string): boolean {
  const normalized = path.posix.normalize(decodedPath)
  return (
    normalized === '/api' ||
    normalized.startsWith('/api/') ||
    normalized === '/health' ||
    normalized.startsWith('/health/')
  )
}

function hasUnsafeSegment(decodedPath: string): boolean {
  return decodedPath
    .split('/')
    .filter(Boolean)
    .some(seg => seg === '.' || seg === '..' || seg.startsWith('.'))
}

async function resolveSafeFile(rootRealPath: string, decodedPath: string): Promise<string | null> {
  const segments = decodedPath.split('/').filter(Boolean)
  if (segments.length === 0) return null
  if (segments.some(seg => seg === '.' || seg === '..' || seg.startsWith('.'))) return null

  const candidate = path.resolve(rootRealPath, ...segments)
  if (!candidate.startsWith(rootRealPath + path.sep)) return null

  try {
    const real = await realpath(candidate)
    if (!real.startsWith(rootRealPath + path.sep)) return null
    const info = await stat(real)
    if (!info.isFile()) return null
    return real
  } catch {
    return null
  }
}

function cacheControlFor(decodedPath: string, filePath: string): string {
  if (path.basename(filePath) === 'index.html') return 'no-cache'
  if (decodedPath.startsWith('/assets/')) return 'public, max-age=31536000, immutable'
  return 'public, max-age=3600'
}

/**
 * Serves built frontend assets and SPA fallback via Fastify's notFoundHandler so registered
 * `/api/*` and `/health` routes always match first and pass through `registerAuthGate`.
 */
export function registerStaticFrontend(app: FastifyInstance, staticDir: string): void {
  const rootRealPath = realpathSync(staticDir)
  const indexFilePath = path.join(rootRealPath, 'index.html')
  let cachedIndexHtml: Buffer | null = null
  try {
    cachedIndexHtml = readFileSync(indexFilePath)
  } catch {
    cachedIndexHtml = null
  }

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const decodedPath = decodeRequestPathname(req.url)
    if (decodedPath === null) {
      return reply.code(400).send({ error: 'Bad request' })
    }

    // Never serve static assets or SPA fallback for /api/* or /health (even when percent-encoded).
    if (isReservedPath(decodedPath)) {
      return reply.code(404).send({ error: 'Not found' })
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return reply.code(404).send({ error: 'Not found' })
    }

    const filePath = await resolveSafeFile(rootRealPath, decodedPath)
    if (filePath) {
      const buf = filePath === indexFilePath && cachedIndexHtml !== null
        ? cachedIndexHtml
        : await readFile(filePath)
      const ext = path.extname(filePath).toLowerCase()
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
      reply
        .code(200)
        .header('content-type', contentType)
        .header('cache-control', cacheControlFor(decodedPath, filePath))
        .header('content-security-policy', DASHBOARD_CSP)
        .header('content-length', String(buf.length))
      return req.method === 'HEAD' ? reply.send() : reply.send(buf)
    }

    // Missing assets, dotfiles, traversal attempts, and extensioned paths return 404 (not index.html).
    if (hasUnsafeSegment(decodedPath) || decodedPath.startsWith('/assets/') || path.posix.extname(decodedPath) !== '') {
      return reply.code(404).send({ error: 'Not found' })
    }

    if (cachedIndexHtml === null) {
      return reply.code(404).send({ error: 'Not found' })
    }
    reply
      .code(200)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-cache')
      .header('content-security-policy', DASHBOARD_CSP)
      .header('content-length', String(cachedIndexHtml.length))
    return req.method === 'HEAD' ? reply.send() : reply.send(cachedIndexHtml)
  }

  if (typeof app.rateLimit === 'function') {
    app.setNotFoundHandler({ preHandler: app.rateLimit() }, handler)
  } else {
    app.setNotFoundHandler(handler)
  }
}

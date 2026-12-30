import { execFile } from 'child_process'
import { promisify } from 'util'
import { mkdtemp, rm } from 'fs/promises'
import path from 'path'
import os from 'os'
import type { FastifyInstance } from 'fastify'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { projects, projectDocs, runs } from '../db/schema.js'
import { storeRun } from '../db/store-run.js'
import { summarizeScan } from '../scan-report.js'
import { requireAdmin } from '../gate.js'
import { loadCli } from '../cli-modules.js'
import { encryptIfNeeded, decryptIfNeeded } from '../crypto.js'
import { computeHealthForRun } from '../services/health.js'
import { SAFE_BRANCH, SAFE_REL_PATH, assertGitVersionSupported, assertSafeRepoUrl, pinnedResolve, resolveInside, resolveSafeRepoUrl, sameOrigin, sanitizeError } from '../scan-safety.js'

/** Asynchronous: a clone can take minutes and must not stall every other request. */
const git = promisify(execFile)

let scanInProgress = false

export const repoPatchSchema = z.object({
  repoUrl: z.string().url().max(500).optional().or(z.literal('')),
  repoToken: z.string().max(500).optional(),
  repoBranch: z.string().regex(SAFE_BRANCH).optional(),
  testPath: z.string().regex(SAFE_REL_PATH).optional().or(z.literal('')),
  appCodePath: z.string().regex(SAFE_REL_PATH).optional().or(z.literal('')),
  junitPath: z.string().regex(SAFE_REL_PATH).optional().or(z.literal(''))
})

export const scanBodySchema = z.object({
  scanCodebase: z.boolean().optional()
})

export function buildRepoPatchUpdates(
  data: z.infer<typeof repoPatchSchema>,
  existingRepoUrl: string | null
): Record<string, unknown> {
  const updates: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) {
      if (k === 'repoToken' && v) {
        updates[k] = encryptIfNeeded(v as string)
      } else {
        updates[k] = v || null
      }
    }
  }

  // Clear the stored token when clearing repoUrl or switching to a different origin.
  if (data.repoUrl === '' || (data.repoUrl && !data.repoToken && !sameOrigin(existingRepoUrl, data.repoUrl))) {
    updates.repoToken = null
  }
  return updates
}

/** Builds hardened git config and env so credentials never appear in argv/URL and hooks/LFS/global config cannot run. */
export function buildGitCloneConfigAndEnv(
  tmpDir: string,
  target: { url: URL; addresses: string[] },
  rawToken: string | null
): { gitConfig: Array<[string, string]>; gitEnv: NodeJS.ProcessEnv } {
  const gitConfig: Array<[string, string]> = [
    ['core.symlinks', 'false'], // a hostile repo cannot plant symlinks that read host files
    ['core.hooksPath', '/dev/null'],
    ['init.templateDir', ''],
    ['protocol.file.allow', 'never'],
    ['protocol.ext.allow', 'never'],
    ['http.followRedirects', 'false'],
    ['advice.detachedHead', 'false'],
    ...pinnedResolve(target.url, target.addresses)
  ]
  if (rawToken) {
    gitConfig.push(['http.extraHeader', `Authorization: Basic ${Buffer.from(`x-access-token:${rawToken}`).toString('base64')}`])
  }
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: tmpDir,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: String(gitConfig.length)
  }
  gitConfig.forEach(([k, v], i) => {
    gitEnv[`GIT_CONFIG_KEY_${i}`] = k
    gitEnv[`GIT_CONFIG_VALUE_${i}`] = v
  })
  return { gitConfig, gitEnv }
}

export async function scanRoutes(app: FastifyInstance) {
  app.patch('/api/projects/:slug/repo', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const { slug } = req.params as { slug: string }
    const [project] = await db.select().from(projects).where(eq(projects.slug, slug))
    if (!project) { reply.code(404); return { error: 'not found' } }

    const body = repoPatchSchema.safeParse(req.body)
    if (!body.success) { reply.code(400); return { error: 'invalid', details: body.error.flatten() } }
    if (body.data.repoUrl) {
      try { await assertSafeRepoUrl(body.data.repoUrl) } catch (e) { reply.code(400); return { error: e instanceof Error ? e.message : 'invalid repoUrl' } }
    }

    const updates = buildRepoPatchUpdates(body.data, project.repoUrl)

    if (Object.keys(updates).length > 0) {
      await db.update(projects).set(updates).where(eq(projects.id, project.id))
    }

    return { updated: true }
  })

  app.get('/api/projects/:slug/repo', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const { slug } = req.params as { slug: string }
    const [project] = await db.select().from(projects).where(eq(projects.slug, slug))
    if (!project) { reply.code(404); return { error: 'not found' } }

    return {
      repoUrl: project.repoUrl,
      hasToken: !!project.repoToken,
      repoBranch: project.repoBranch ?? 'main',
      testPath: project.testPath ?? '.',
      appCodePath: project.appCodePath,
      junitPath: project.junitPath,
      lastScanAt: project.lastScanAt
    }
  })

  app.post('/api/projects/:slug/scan', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const { slug } = req.params as { slug: string }
    const [project] = await db.select().from(projects).where(eq(projects.slug, slug))
    if (!project) { reply.code(404); return { error: 'not found' } }
    if (!project.repoUrl) { reply.code(400); return { error: 'no repo URL configured — set it via Admin or PATCH /projects/:slug/repo' } }
    const configuredRepoUrl = project.repoUrl

    const parsedBody = scanBodySchema.safeParse(req.body ?? {})
    if (!parsedBody.success) { reply.code(400); return { error: 'invalid payload', details: parsedBody.error.flatten() } }
    const body = parsedBody.data

    if (scanInProgress) { reply.code(429); return { error: 'another scan is already running; try again shortly' } }
    scanInProgress = true

    let tmpDir: string | null = null
    const log: string[] = []
    let rawToken: string | null = null

    // everything after taking the lock is inside try, so a failure can never leave it held
    try {
      tmpDir = await mkdtemp(path.join(os.tmpdir(), 'testpulse-scan-'))
      rawToken = decryptIfNeeded(project.repoToken)
      if (project.repoToken && !rawToken) { reply.code(500); return { error: 'The stored access token cannot be decrypted. Enter it again.' } }
      const branch = project.repoBranch ?? 'main'
      if (!SAFE_BRANCH.test(branch)) {
        reply.code(400)
        return { error: `Invalid branch name "${branch}" — must not start with '-' and only alphanumeric, dots, slashes, dashes, underscores allowed` }
      }

      const target = await resolveSafeRepoUrl(configuredRepoUrl)
      const repoUrl = target.url.toString()

      await assertGitVersionSupported()
      const { gitEnv } = buildGitCloneConfigAndEnv(tmpDir, target, rawToken)

      log.push(`Cloning ${project.repoUrl} (branch: ${branch})…`)
      await git('git', ['clone', '--depth', '1', '--filter=blob:limit=5m', '--single-branch', '--no-tags', '--branch', branch, '--', repoUrl, `${tmpDir}/repo`], {
        timeout: 120_000,
        env: gitEnv,
        maxBuffer: 10 * 1024 * 1024
      })
      log.push('Clone complete.')

      const repoRoot = await resolveInside(tmpDir, 'repo')
      const testDir = await resolveInside(repoRoot, project.testPath ?? '.')
      const appDir = project.appCodePath ? await resolveInside(repoRoot, project.appCodePath) : null
      if (project.junitPath && !SAFE_REL_PATH.test(project.junitPath)) throw new Error('junitPath escapes the repository')

      const redactTmp = (err: unknown) => sanitizeError(err, [rawToken, tmpDir, repoRoot])

      let commitSha: string | null = null
      try {
        commitSha = (await git('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, env: gitEnv, timeout: 15_000 })).stdout.trim().slice(0, 12)
      } catch { /* ignore */ }

      // Dynamic import CLI modules (they're in the same monorepo — CLI must be built first)
      const { analyzeDirectory, scanCodebase, findJunitFiles, parseJunitFile, computeScore, redactSecrets } = await loadCli()

      // 1. Static analysis
      log.push(`Analysing tests in ${project.testPath ?? '.'}…`)
      const outcome = await analyzeDirectory(testDir, { rootBoundary: repoRoot, maxFiles: 20_000 })
      const report = summarizeScan(outcome, repoRoot, computeScore, redactSecrets)
      const { score, critical, filesScanned } = report
      const totalIssues = report.issues.length

      log.push(`Found ${totalIssues} issues (${critical} critical) across ${filesScanned} files. Score: ${score}/100`)

      // 2. JUnit XML (if path configured) — validate every path stays inside repoRoot BEFORE reading it
      const scenarios: Awaited<ReturnType<typeof parseJunitFile>> = []
      if (project.junitPath) {
        try {
          const matchedFiles = await findJunitFiles(repoRoot, project.junitPath)
          const safeFiles: string[] = []
          for (const file of matchedFiles) safeFiles.push(await resolveInside(repoRoot, file))
          for (const safeFile of safeFiles) scenarios.push(...await parseJunitFile(safeFile))
          log.push(`JUnit: ${safeFiles.length} files, ${scenarios.length} scenarios found.`)
        } catch (err) {
          log.push(`JUnit parse error: ${redactTmp(err)}`)
        }
      }

      // 3. Store the run
      const run = await storeRun({
        run: { projectId: project.id, commitSha, branch, score, totalIssues, criticalIssues: critical, filesScanned },
        issues: report.issues,
        endpoints: report.endpoints,
        scenarios
      })
      if (report.endpoints.length > 0) log.push(`Extracted ${report.endpoints.length} endpoint references.`)

      // 4. Codebase scan (if appCodePath configured)
      if (appDir && body.scanCodebase !== false) {
        try {
          const codeFiles = await scanCodebase(appDir)
          log.push(`Codebase scan: found ${codeFiles.length} app source files.`)
          // Deduplicate by filename before batching so ON CONFLICT DO UPDATE never hits the same key twice.
          const dedupedDocs = new Map<string, {
            projectId: string
            filename: string
            contentText: string
            chunks: Array<{ index: number; heading: string; text: string }>
            charCount: number
            source: string
          }>()
          for (const f of codeFiles.slice(0, 100)) {
            const filename = `[codebase] ${f.relativePath}`
            dedupedDocs.set(filename, {
              projectId: project.id,
              filename,
              contentText: f.content.slice(0, 500_000),
              chunks: [{ index: 0, heading: `[${f.layer.toUpperCase()}] ${f.relativePath}`, text: f.content.slice(0, 50_000) }],
              charCount: f.content.length,
              source: 'repo-scan'
            })
          }
          const docValues = [...dedupedDocs.values()]
          if (docValues.length > 0) {
            await db.transaction(async (tx) => {
              await tx.insert(projectDocs).values(docValues).onConflictDoUpdate({
                target: [projectDocs.projectId, projectDocs.filename],
                set: {
                  contentText: sql`excluded.content_text`,
                  chunks: sql`excluded.chunks`,
                  charCount: sql`excluded.char_count`,
                  source: sql`excluded.source`
                }
              })
            })
          }
        } catch (err) {
          log.push(`Codebase scan error: ${redactTmp(err)}`)
        }
      }

      // 5. Compute health score
      try {
        const runCreatedAt = run.createdAt instanceof Date ? run.createdAt : new Date(run.createdAt)
        const health = await computeHealthForRun(project.id, run.id, runCreatedAt, score, critical)
        await db.update(runs).set({ healthScore: health.score }).where(eq(runs.id, run.id))
        log.push(`Health score: ${health.score}/100`)
      } catch (err) {
        req.log.warn({ err, runId: run.id }, 'health computation failed during scan')
      }

      // Update last scan timestamp
      await db.update(projects).set({ lastScanAt: new Date() }).where(eq(projects.id, project.id))

      log.push(`Run ${run.id} saved.`)
      return { runId: run.id, score, totalIssues, critical, filesScanned, log }
    } catch (err) {
      req.log.error({ err: sanitizeError(err, [rawToken]) }, 'scan failed')
      reply.code(500)
      return { error: 'Scan failed. Check server logs for details.' }
    } finally {
      scanInProgress = false
      if (tmpDir) { try { await rm(tmpDir, { recursive: true, force: true }) } catch { /* cleanup best-effort */ } }
    }
  })
}

import { createHash } from 'crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { parse } from '@typescript-eslint/typescript-estree'
import { extractTestCases } from '../parsers/playwright-model.js'
import { parseFeature } from '../parsers/karate.js'
import { isJsxFile } from '../parsers/jsx.js'
import { redactSecrets } from '../utils/redact.js'
import { oneLine } from '../utils/text.js'
import { callJudge, validateEvaluations, type Evaluation, type JudgeProvider } from './client.js'
import { createBoundaryNonce, PROMPT_VERSION, wrapUntrustedCode } from './prompt.js'
import type { Issue } from '../types.js'

export interface JudgedFile {
  file: string
  evaluations: Array<Evaluation & { line: number }>
  cached: boolean
}

export interface JudgeOptions {
  apiKey: string
  model: string
  provider?: JudgeProvider
  baseUrl?: string
  cacheDir?: string
  maxFileChars?: number
  /** Imports are only followed to files inside this directory (default: the test file's own directory). */
  rootDir?: string
}

/**
 * The cache lives in the user's cache directory, not in the analysed project: a committed cache entry would let
 * anyone who can open a pull request choose their own scores.
 */
export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TESTPULSE_CACHE_DIR) return path.resolve(env.TESTPULSE_CACHE_DIR)
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'testpulse', 'judge')
}

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_IMPORTS = 3
const IMPORT_CHARS = 8000
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/

/**
 * The real path of `candidate` when it is a source file inside `root`. The import specifier comes from the analysed
 * code, so without this `from '../../.ssh/id_rsa'` would send that file to the API.
 */
async function sourceInside(root: string, candidate: string): Promise<string | null> {
  try {
    const real = await realpath(candidate)
    const rel = path.relative(root, real)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    if (rel.split(path.sep).some(part => part.startsWith('.') || part === 'node_modules')) return null
    return SOURCE_FILE.test(real) ? real : null
  } catch {
    return null
  }
}

export async function resolveLocalImports(source: string, filePath: string, rootDir: string): Promise<Array<{ rel: string; text: string }>> {
  const dir = path.dirname(filePath)
  const root = await realpath(rootDir)
  const found: Array<{ rel: string; text: string }> = []
  const re = /from\s+['"](\.{1,2}\/[^'"]+)['"]/g
  for (const m of source.matchAll(re)) {
    if (found.length >= MAX_IMPORTS) break
    const base = path.resolve(dir, m[1].replace(/\.js$/, ''))
    for (const ext of ['.ts', '.tsx', '.js', '/index.ts', '']) {
      const candidate = base + ext
      if (/\.(spec|test)\.[tj]sx?$/.test(candidate)) continue
      const file = await sourceInside(root, candidate)
      if (!file) continue
      try {
        const st = await stat(file)
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
        // redact before cutting: a truncated credential may no longer look like one
        found.push({ rel: path.relative(dir, candidate), text: redactSecrets(await readFile(file, 'utf-8')).slice(0, IMPORT_CHARS) })
        break
      } catch { /* not a readable file, try next extension */ }
    }
  }
  return found
}

function listTests(source: string, filePath: string): Array<{ name: string; line: number }> {
  if (filePath.endsWith('.feature')) {
    return parseFeature(source).scenarios.map(s => ({ name: s.name, line: s.line }))
  }
  const ast = parse(source, { loc: true, range: true, jsx: isJsxFile(filePath) })
  return extractTestCases(ast, source).map(t => ({ name: t.name, line: t.line }))
}

export async function judgeFile(filePath: string, staticIssues: Issue[], opts: JudgeOptions): Promise<JudgedFile | null> {
  const st = await stat(filePath)
  if (!st.isFile()) {
    throw new Error(`File ${filePath} is not a regular file`)
  }
  if (st.size > MAX_FILE_BYTES) {
    throw new Error(`File ${filePath} exceeds ${MAX_FILE_BYTES} byte limit`)
  }
  const raw = await readFile(filePath, 'utf-8')
  const tests = listTests(raw, filePath)
  if (tests.length === 0) return null

  const maxChars = opts.maxFileChars ?? 30_000
  const source = redactSecrets(raw).slice(0, maxChars)
  const imports = filePath.endsWith('.feature') ? [] : await resolveLocalImports(raw, filePath, opts.rootDir ?? path.dirname(filePath))

  const findings = staticIssues.length
    ? staticIssues.map(i => `- line ${i.line} [${oneLine(i.rule)}] ${oneLine(redactSecrets(i.message))}`).join('\n')
    : '(none)'
  const safeTests = tests.map(t => ({ ...t, safeName: oneLine(redactSecrets(t.name)) }))
  const untrustedSection = [
    `<test_file path="${oneLine(path.basename(filePath))}">\n${source}\n</test_file>`,
    ...imports.map(i => `<module_under_test path="${oneLine(i.rel)}">\n${i.text}\n</module_under_test>`),
    `<static_findings>\n${findings}\n</static_findings>`,
    `<tests_to_evaluate>\n${safeTests.map(t => `- "${t.safeName}" (line ${t.line})`).join('\n')}\n</tests_to_evaluate>`
  ].join('\n\n')

  // Cache key is computed before adding the per-call random boundary nonce so caching stays deterministic.
  const provider = opts.provider ?? 'anthropic'
  const cacheInput = `${PROMPT_VERSION}|${provider}|${opts.model}|${untrustedSection}`
  const key = createHash('sha256').update(cacheInput).digest('hex')
  const cacheFile = opts.cacheDir ? path.join(opts.cacheDir, `${key}.json`) : null
  if (cacheFile) {
    try {
      const cacheSt = await stat(cacheFile)
      if (cacheSt.isFile() && cacheSt.size <= MAX_FILE_BYTES) {
        const rawCached: unknown = JSON.parse(await readFile(cacheFile, 'utf-8'))
        if (Array.isArray(rawCached)) {
          const cached = validateEvaluations({ evaluations: rawCached })
          if (cached.length > 0 && cached.length === rawCached.length) {
            return { file: filePath, evaluations: attachLines(cached, safeTests), cached: true }
          }
        }
      }
    } catch { /* missing or corrupt cache entry: fall through and re-judge */ }
  }

  const boundaryNonce = createBoundaryNonce()
  const content = wrapUntrustedCode(untrustedSection, boundaryNonce)

  const evals = await callJudge(content, {
    apiKey: opts.apiKey,
    model: opts.model,
    provider,
    baseUrl: opts.baseUrl,
    boundaryNonce
  })
  if (opts.cacheDir && cacheFile && evals.length > 0) {
    await mkdir(opts.cacheDir, { recursive: true })
    await writeFile(cacheFile, JSON.stringify(evals))
  }
  return { file: filePath, evaluations: attachLines(evals, safeTests), cached: false }
}

function attachLines(
  evals: Evaluation[],
  tests: Array<{ name: string; safeName: string; line: number }>
): Array<Evaluation & { line: number }> {
  const byName = new Map<string, number>()
  for (const t of tests) {
    if (!byName.has(t.safeName)) byName.set(t.safeName, t.line)
  }
  for (const t of tests) {
    if (!byName.has(t.name)) byName.set(t.name, t.line)
  }
  return evals.map(e => ({ ...e, line: byName.get(e.test_name) ?? 0 }))
}

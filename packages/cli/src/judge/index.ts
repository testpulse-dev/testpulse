import { createHash } from 'crypto'
import { existsSync } from 'fs'
import { mkdir, readFile, realpath, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { parse } from '@typescript-eslint/typescript-estree'
import { extractTestCases } from '../parsers/playwright-model.js'
import { parseFeature } from '../parsers/karate.js'
import { isJsxFile } from '../parsers/jsx.js'
import { redactSecrets } from '../rules/security-hygiene.js'
import { callJudge, type Evaluation, type JudgeProvider } from './client.js'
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

async function resolveLocalImports(source: string, filePath: string, rootDir: string): Promise<Array<{ rel: string; text: string }>> {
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
  try {
    const ast = parse(source, { loc: true, range: true, jsx: isJsxFile(filePath) })
    return extractTestCases(ast, source).map(t => ({ name: t.name, line: t.line }))
  } catch {
    return []
  }
}

export async function judgeFile(filePath: string, staticIssues: Issue[], opts: JudgeOptions): Promise<JudgedFile | null> {
  const raw = await readFile(filePath, 'utf-8')
  const tests = listTests(raw, filePath)
  if (tests.length === 0) return null

  const maxChars = opts.maxFileChars ?? 30_000
  const source = redactSecrets(raw).slice(0, maxChars)
  const imports = filePath.endsWith('.feature') ? [] : await resolveLocalImports(raw, filePath, opts.rootDir ?? path.dirname(filePath))

  const findings = staticIssues.length
    ? staticIssues.map(i => `- line ${i.line} [${i.rule}] ${i.message}`).join('\n')
    : '(none)'
  const untrustedSection = [
    `<test_file path="${path.basename(filePath)}">\n${source}\n</test_file>`,
    ...imports.map(i => `<module_under_test path="${i.rel}">\n${i.text}\n</module_under_test>`)
  ].join('\n\n')
  const trustedSection = [
    `<static_findings>\n${findings}\n</static_findings>`,
    `<tests_to_evaluate>\n${tests.map(t => `- "${t.name}" (line ${t.line})`).join('\n')}\n</tests_to_evaluate>`
  ].join('\n\n')

  // Cache key is computed before adding the per-call random boundary nonce so caching stays deterministic.
  const provider = opts.provider ?? 'anthropic'
  const cacheInput = `${PROMPT_VERSION}|${provider}|${opts.model}|${untrustedSection}\n\n${trustedSection}`
  const key = createHash('sha256').update(cacheInput).digest('hex')
  const cacheFile = opts.cacheDir ? path.join(opts.cacheDir, `${key}.json`) : null
  if (cacheFile && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(await readFile(cacheFile, 'utf-8')) as Evaluation[]
      return { file: filePath, evaluations: attachLines(cached, tests), cached: true }
    } catch { /* corrupt cache entry: fall through and re-judge */ }
  }

  const boundaryNonce = createBoundaryNonce()
  const content = `${wrapUntrustedCode(untrustedSection, boundaryNonce)}\n\n${trustedSection}`

  const evals = await callJudge(content, {
    apiKey: opts.apiKey,
    model: opts.model,
    provider,
    baseUrl: opts.baseUrl,
    boundaryNonce
  })
  if (cacheFile) {
    await mkdir(opts.cacheDir!, { recursive: true })
    await writeFile(cacheFile, JSON.stringify(evals))
  }
  return { file: filePath, evaluations: attachLines(evals, tests), cached: false }
}

function attachLines(evals: Evaluation[], tests: Array<{ name: string; line: number }>): Array<Evaluation & { line: number }> {
  const byName = new Map(tests.map(t => [t.name, t.line]))
  return evals.map(e => ({ ...e, line: byName.get(e.test_name) ?? 0 }))
}

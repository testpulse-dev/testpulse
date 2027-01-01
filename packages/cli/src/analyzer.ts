import { execFileSync } from 'child_process'
import { realpathSync, type Stats } from 'fs'
import { lstat, readdir, readFile, realpath, stat } from 'fs/promises'
import os from 'os'
import path from 'path'
import { parse } from '@typescript-eslint/typescript-estree'
import { isJsxFile } from './parsers/jsx.js'
import { parsePlaywrightDetailed } from './parsers/playwright.js'
import { extractPlaywrightEndpoints } from './parsers/playwright-api.js'
import { parseKarate } from './parsers/karate.js'
import { parseCucumberSteps, looksLikeCucumberStepFile } from './parsers/cucumber-steps.js'
import { parseCucumberJava, looksLikeCucumberJavaStepFile } from './parsers/cucumber-java.js'
import { parseSeleniumJava, looksLikeSeleniumJava } from './parsers/selenium-java.js'
import { parseJava } from './parsers/java-model.js'
import { buildJavaIndex, type JavaProjectIndex } from './parsers/java-project.js'
import { buildTsProjectIndex, type TsProjectIndex } from './parsers/ts-project.js'
import { extractVitestEndpoints, parseVitestApi, hasHttpApiCall } from './parsers/vitest-api.js'
import { extractCypressEndpoints, parseCypressDetailed, looksLikeCypress } from './parsers/cypress.js'
import { extractRestAssuredEndpoints, looksLikeRestAssured } from './parsers/rest-assured.js'
import { RULE_REGISTRY } from './rule-registry.js'
import { countTests } from './test-count.js'
import { buildKarateContext, type KarateProjectContext } from './parsers/karate-project.js'
import { scanAiApp } from './rules/ai-app.js'
import { scanSecurityHygiene } from './rules/security-hygiene.js'
import { collectFailedRelFiles, createDirectoryScopeMatcher } from './utils/baseline.js'
import { fingerprintFor } from './utils/fingerprint.js'
import { parseInlineDirectives, checkInlineSuppression } from './utils/inline-ignore.js'
import { redactSecrets } from './utils/redact.js'
import { stripCommentsForClassification } from './security/classify.js'
import { oneLine } from './utils/text.js'
import { DEFAULT_SKIPPED_DIRS, isInsideBoundary, resolveRealIfInside, walkFiles } from './utils/walk.js'
import {
  loadConfig,
  isFileIgnored,
  shouldSkipRule,
  applySeverityOverride,
  type ResolvedConfig,
  type TestpulseConfig
} from './utils/config.js'
import type { AnalysisResult, EndpointCoverage, Issue } from './types.js'

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_TS_INDEX_FILES = 2000

/** Installed dependencies, version control and build or report output: not the project's own tests. */
const inSkippedDir = (relPath: string) => relPath.split(/[\\/]/).slice(0, -1).some(part => DEFAULT_SKIPPED_DIRS.has(part))
const hasSkippedSegment = (absPath: string) => absPath.split(/[\\/]/).some(part => DEFAULT_SKIPPED_DIRS.has(part))

type Framework =
  | 'playwright'
  | 'karate'
  | 'cucumber-ts'
  | 'cucumber-java'
  | 'selenium-java'
  | 'rest-assured'
  | 'cypress'
  | 'vitest-api'
  | 'vitest-unit'
  | null

export interface AnalyzeOptions {
  skipIgnores?: boolean
  skipInlineIgnores?: boolean
  /** Optional explicit list of file paths (absolute) to restrict analysis to. Empty array analyses 0 files. */
  onlyFiles?: string[]
  /** Optional filter applied after project indexing so cross-file helpers still resolve (e.g. --changed-since). */
  fileFilter?: (absolutePath: string) => boolean
  /** When true, only extract HTTP/API endpoints and skip quality, security-hygiene, and ai-app rules. */
  endpointsOnly?: boolean
  /** Fallback root for fingerprints when neither `.testpulse/` nor a git repository root exists. */
  fingerprintRoot?: string
  /** Optional workspace boundary; symlinks, imports, and config traversal will not escape it. */
  rootBoundary?: string
  /** Maximum number of files visited during directory traversal (forwarded to `walkFiles`). */
  maxFiles?: number
}

function realOrResolved(target: string): string {
  try {
    return realpathSync.native(target)
  } catch {
    return path.resolve(target)
  }
}

function findGitRoot(dir: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    return out ? realOrResolved(out) : null
  } catch {
    return null
  }
}

export interface AnalyzeOutcome {
  results: AnalysisResult[]
  suppressed: number
  inlineSuppressed: number
  inlineSuppressedMissingReason: number
  staleIgnoreFingerprints: string[]
  endpoints: EndpointCoverage[]
  config: ResolvedConfig
  /** True when directory traversal or file list stopped early due to `opts.maxFiles`. */
  truncated?: boolean
}

const TEST_FILENAME_RE = /\.(?:spec|test|e2e|pw|api|int)\.(?:[cm]?[jt]sx?)$/i
const PW_BROKEN_SUFFIX_RE = /\.(?:spec|e2e|pw)\.[cm]?[jt]sx?$/i
const E2E_ONLY_SUFFIX_RE = /\.(?:e2e|pw)\.[cm]?[jt]sx?$/i
const PLAYWRIGHT_IMPORT_RE = /(?:from\s+|require\s*\(\s*)['"]@playwright\/(?:test|experimental-ct-[\w-]+)['"]/
const LOCAL_TEST_IMPORT_RE =
  /import[ \t]+(?:type[ \t]+)?\{[^}'"]{1,300}\btest\b[^}'"]{0,300}\}[ \t]+from[ \t]+['"](\.\.?\/[^'"\r\n]{1,500})['"]|\b(?:const|let|var)[ \t]+(?:\{[^}'"]{1,300}\btest\b[^}'"]{0,300}\}|test)[ \t]*=[ \t]*require[ \t]*\([ \t]*['"](\.\.?\/[^'"\r\n]{1,500})['"][ \t]*\)/g
const TESTING_LIBRARY_IMPORT_RE = /(?:from\s+|require\s*\(\s*)['"]@testing-library\//
const SUPERTEST_IMPORT_RE = /(?:from\s+|require\s*\(\s*)['"]supertest['"]/
const VITEST_OR_JEST_IMPORT_RE = /(?:from\s+|require\s*\(\s*)['"](?:vitest|@jest\/globals)['"]/
const HAS_TEST_CALL_RE =
  /\b(?:describe|context|test|it|specify)(?:\s*\.\s*(?:only|skip|fixme|fail|slow|concurrent|sequential|each|describe|serial|parallel)){0,3}\s*\(/
const HAS_PW_TEST_CALL_RE =
  /\b(?:test|it)(?:\s*\.\s*(?:only|skip|fixme|fail|slow|concurrent|sequential|each|describe|serial|parallel)){0,3}\s*\(/
const PLAYWRIGHT_STRONG_CUE_RE =
  /\basync\s*\(\s*\{[^})]{0,200}\b(?:page|request|context|browser)\b|\b(?:locator|frameLocator)\s*\(|\b[Bb]rowserContext\b|\bpage\s*\.\s*(?:goto|locator|frameLocator|getBy(?:Role|Text|Label|TestId|Placeholder|AltText|Title)|click|dblclick|fill|press|check|uncheck|selectOption|hover|waitFor|route|unroute|evaluate|screenshot|reload|goBack|goForward|close|title|url|content|setContent|frame|keyboard|mouse|request|context)\b/
const PLAYWRIGHT_CUE_RE =
  /\bpage\s*\.\s*(?:goto|locator|getBy\w+|frameLocator|click|fill|press|waitFor\w*|route|unroute|evaluate|screenshot|setViewportSize|reload|goBack|goForward|title|url|content|context|close|pause|on|once|expect)\b|\bbrowser(?:Context|Type)?\s*\.\s*(?:newContext|newPage|close|contexts)\b|\blocator\s*\(|\bframeLocator\s*\(|\bexpect\s*\(\s*page\s*\)/
const PLAYWRIGHT_GETBY_RE = /(?<!\bscreen[ \t]{0,10}\.[ \t]{0,10})\bgetBy(?:Role|Text|Label|TestId|Placeholder|AltText|Title)\s*\(/
const PLAYWRIGHT_POM_FIXTURE_RE = /\basync\s*\(\s*\{[^})]{0,200}\b\w+Page\b/
export const RELATIVE_IMPORT_RE =
  /(?:^|[;\r\n]|\*\/)[ \t]*(?:import|export)[ \t]+(?:(?:(?:type[ \t]+)?\{[^'"};]{1,500}\}|[^\s'"\r\n](?:[^'"\r\n;]{0,298}[^\s'"\r\n])?)[ \t]+from[ \t]+)?['"](\.\.?\/[^'"\r\n]{1,500})['"]|import[ \t]*\([ \t]*['"](\.\.?\/[^'"\r\n]{1,500})['"][ \t]*\)|require[ \t]*\([ \t]*['"](\.\.?\/[^'"\r\n]{1,500})['"][ \t]*\)/g

function looksLikeJsOrTs(file: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(file)
}

function looksLikeOversizedTestFile(file: string): boolean {
  return (
    /\.cy\.[cm]?[jt]sx?$/i.test(file) ||
    file.endsWith('.feature') ||
    TEST_FILENAME_RE.test(file) ||
    /(?:Test|Tests|IT|Steps?|StepDefs?)\.java$/i.test(file)
  )
}

function canParseTs(source: string, file: string): boolean {
  try {
    parse(source, { loc: false, range: false, jsx: isJsxFile(file) })
    return true
  } catch {
    return false
  }
}

async function readFileWithinLimit(absolutePath: string, size: number): Promise<string | null> {
  if (size > MAX_FILE_BYTES) return null
  try {
    return await readFile(absolutePath, 'utf-8')
  } catch {
    return null
  }
}

const MAX_FIXTURE_DEPTH = 2

async function isPlaywrightFixtureModule(
  filePath: string,
  boundaryReal: string | null,
  fixtureCache: Map<string, boolean>,
  depth = 0,
  visiting = new Set<string>()
): Promise<{ found: boolean; uncertain: boolean }> {
  if (depth > MAX_FIXTURE_DEPTH) return { found: false, uncertain: true }
  if (/\.d\.[cm]?ts$/i.test(filePath) || hasSkippedSegment(filePath)) return { found: false, uncertain: false }
  let candReal: string
  let size: number
  try {
    const st = await lstat(filePath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_FILE_BYTES) return { found: false, uncertain: false }
    candReal = await realpath(filePath)
    if (boundaryReal !== null && !isInsideBoundary(candReal, boundaryReal)) return { found: false, uncertain: false }
    size = st.size
  } catch {
    return { found: false, uncertain: false }
  }
  const cached = fixtureCache.get(candReal)
  if (cached !== undefined) return { found: cached, uncertain: false }
  if (visiting.has(candReal)) return { found: false, uncertain: true }
  visiting.add(candReal)

  try {
    const src = await readFileWithinLimit(filePath, size)
    if (src === null) {
      fixtureCache.set(candReal, false)
      return { found: false, uncertain: false }
    }
    const clean = stripCommentsForClassification(src)
    if (PLAYWRIGHT_IMPORT_RE.test(clean)) {
      fixtureCache.set(candReal, true)
      return { found: true, uncertain: false }
    }
    const re = new RegExp(RELATIVE_IMPORT_RE.source, 'g')
    let match: RegExpExecArray | null
    let uncertain = false
    while ((match = re.exec(clean)) !== null) {
      const spec = match[1] ?? match[2] ?? match[3]
      if (!spec) continue
      if (depth >= MAX_FIXTURE_DEPTH) {
        uncertain = true
        break
      }
      for (const nextCand of candidateTargetsForSpecifier(filePath, spec)) {
        const sub = await isPlaywrightFixtureModule(nextCand, boundaryReal, fixtureCache, depth + 1, visiting)
        if (sub.found) {
          fixtureCache.set(candReal, true)
          return { found: true, uncertain: false }
        }
        if (sub.uncertain) uncertain = true
      }
    }
    if (!uncertain) fixtureCache.set(candReal, false)
    return { found: false, uncertain }
  } finally {
    visiting.delete(candReal)
  }
}

async function importsPlaywrightFixture(
  absolutePath: string,
  codeNoComments: string,
  boundaryReal: string | null,
  fixtureCache: Map<string, boolean>
): Promise<boolean> {
  const re = new RegExp(LOCAL_TEST_IMPORT_RE.source, 'g')
  let match: RegExpExecArray | null
  while ((match = re.exec(codeNoComments)) !== null) {
    const spec = match[1] ?? match[2]
    if (!spec) continue
    for (const candidate of candidateTargetsForSpecifier(absolutePath, spec)) {
      if ((await isPlaywrightFixtureModule(candidate, boundaryReal, fixtureCache)).found) return true
    }
    if (/fixture/i.test(spec) && PLAYWRIGHT_POM_FIXTURE_RE.test(codeNoComments)) {
      return true
    }
  }
  return false
}

async function pickFramework(
  file: string,
  absolutePath: string,
  size: number,
  config?: TestpulseConfig | null,
  boundaryReal: string | null = null,
  fixtureCache: Map<string, boolean> = new Map()
): Promise<{ framework: Framework | 'oversized'; source?: string }> {
  if (size > MAX_FILE_BYTES) {
    return { framework: looksLikeOversizedTestFile(file) ? 'oversized' : null }
  }
  if (/\.cy\.[cm]?[jt]sx?$/i.test(file)) return { framework: 'cypress' }
  if (file.endsWith('.feature')) return { framework: 'karate' }
  if (file.endsWith('.java')) {
    const source = await readFileWithinLimit(absolutePath, size)
    if (source === null) return { framework: null }
    if (looksLikeCucumberJavaStepFile(absolutePath, source)) return { framework: 'cucumber-java', source }
    if (looksLikeSeleniumJava(source) || (/@(?:org\.testng\.annotations\.)?Test\b/.test(source) && /\b\w{0,80}Page\w{0,80}\s{0,20}\./.test(source))) return { framework: 'selenium-java', source }
    if (looksLikeRestAssured(source)) return { framework: 'rest-assured', source }
    return { framework: null }
  }
  if (looksLikeJsOrTs(file)) {
    if (/\.d\.[cm]?ts$/i.test(file)) return { framework: null }
    const source = await readFileWithinLimit(absolutePath, size)
    if (source === null) {
      return { framework: PW_BROKEN_SUFFIX_RE.test(file) ? 'playwright' : null }
    }
    if (looksLikeCucumberStepFile(absolutePath, source)) return { framework: 'cucumber-ts', source }

    const codeNoComments = stripCommentsForClassification(source)
    const isTestFile = TEST_FILENAME_RE.test(file)
    const importsPlaywright = PLAYWRIGHT_IMPORT_RE.test(codeNoComments)
    if (importsPlaywright && (isTestFile || HAS_PW_TEST_CALL_RE.test(codeNoComments))) {
      return { framework: 'playwright', source }
    }
    if (looksLikeCypress(file, source) && (isTestFile || /\b(?:it|test|describe|context|specify)(?:\s*\.\s*(?:only|skip|fixme|fail|slow|each)){0,3}\s*\(/.test(codeNoComments))) {
      return { framework: 'cypress', source }
    }
    if (isTestFile) {
      const importsSupertest = SUPERTEST_IMPORT_RE.test(codeNoComments)
      const importsVitestOrJest = VITEST_OR_JEST_IMPORT_RE.test(codeNoComments)
      if (importsSupertest) return { framework: 'vitest-api', source }
      if (importsVitestOrJest) {
        if (hasHttpApiCall(source)) return { framework: 'vitest-api', source }
        return { framework: config?.scanUnitTests === true ? 'vitest-unit' : null, ...(config?.scanUnitTests === true ? { source } : {}) }
      }

      const hasTestCall = HAS_TEST_CALL_RE.test(codeNoComments)
      if (hasTestCall && PLAYWRIGHT_STRONG_CUE_RE.test(codeNoComments)) {
        return { framework: 'playwright', source }
      }
      if (hasTestCall && hasHttpApiCall(source)) {
        return { framework: 'vitest-api', source }
      }
      const hasPwCue =
        PLAYWRIGHT_CUE_RE.test(codeNoComments) ||
        (!TESTING_LIBRARY_IMPORT_RE.test(codeNoComments) && PLAYWRIGHT_GETBY_RE.test(codeNoComments))
      if (hasTestCall && hasPwCue) {
        return { framework: 'playwright', source }
      }
      if (hasTestCall && (await importsPlaywrightFixture(absolutePath, codeNoComments, boundaryReal, fixtureCache))) {
        return { framework: 'playwright', source }
      }
      if (PW_BROKEN_SUFFIX_RE.test(file) && (hasTestCall || E2E_ONLY_SUFFIX_RE.test(file)) && !canParseTs(source, file)) {
        return { framework: 'playwright', source }
      }
      if (config?.scanUnitTests === true && hasTestCall) {
        return { framework: 'vitest-unit', source }
      }
    }
    return { framework: null }
  }
  return { framework: null }
}

function candidateTargetsForSpecifier(fromFile: string, specifier: string): string[] {
  const raw = path.resolve(path.dirname(fromFile), specifier)
  const ext = path.extname(raw).toLowerCase()
  const stem = ext ? raw.slice(0, -ext.length) : raw

  if (ext === '.js') return [`${stem}.ts`, `${stem}.tsx`, raw]
  if (ext === '.jsx') return [`${stem}.tsx`, `${stem}.ts`, raw]
  if (ext === '.mjs') return [`${stem}.mts`, raw]
  if (ext === '.cjs') return [`${stem}.cts`, raw]
  if (looksLikeJsOrTs(raw)) return [raw]

  return [
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.js`,
    `${raw}.jsx`,
    `${raw}.mts`,
    `${raw}.cts`,
    path.join(raw, 'index.ts'),
    path.join(raw, 'index.tsx'),
    path.join(raw, 'index.js')
  ]
}

async function resolveRelativeTsImports(
  seedFiles: string[],
  initialFiles: string[],
  boundaryDir: string,
  fileCache: Map<string, string>,
  maxFiles = MAX_TS_INDEX_FILES
): Promise<string[]> {
  let boundaryReal: string
  try {
    boundaryReal = await realpath(boundaryDir)
  } catch {
    return []
  }

  const collected = new Set<string>(initialFiles.map(f => path.resolve(f)))
  const queue = seedFiles.map(f => path.resolve(f))
  const visited = new Set<string>()

  while (queue.length > 0 && collected.size < maxFiles) {
    const cur = queue.shift()
    if (cur === undefined) break
    if (visited.has(cur)) continue
    visited.add(cur)

    let source: string | null = fileCache.get(cur) ?? null
    if (source === null) {
      try {
        const st = await lstat(cur)
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_FILE_BYTES) continue
        const curReal = await realpath(cur)
        if (!isInsideBoundary(curReal, boundaryReal)) continue
        source = await readFileWithinLimit(cur, st.size)
      } catch {
        continue
      }
    }
    if (source === null) continue

    RELATIVE_IMPORT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = RELATIVE_IMPORT_RE.exec(source)) !== null) {
      if (collected.size >= maxFiles) break
      const spec = match[1] ?? match[2] ?? match[3]
      if (!spec) continue
      for (const candidate of candidateTargetsForSpecifier(cur, spec)) {
        if (/\.d\.[cm]?ts$/i.test(candidate) || hasSkippedSegment(candidate)) continue
        try {
          const st = await lstat(candidate)
          if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_FILE_BYTES) continue
          const candReal = await realpath(candidate)
          if (!isInsideBoundary(candReal, boundaryReal)) continue
          if (!collected.has(candidate)) {
            collected.add(candidate)
            queue.push(candidate)
          }
          break
        } catch { /* try next extension */ }
      }
    }
  }

  return [...collected]
}

interface ParsedFileOutcome {
  issues: Issue[]
  endpoints: EndpointCoverage[]
  testCount: number
}

function runParser(
  framework: Framework,
  source: string,
  filePath: string,
  karateCtx?: KarateProjectContext,
  javaIndex?: JavaProjectIndex,
  tsIndex?: TsProjectIndex
): ParsedFileOutcome {
  if (framework === 'playwright') {
    return parsePlaywrightDetailed(source, filePath, tsIndex)
  }
  if (framework === 'cypress') {
    return parseCypressDetailed(source, filePath, tsIndex)
  }
  if (framework === 'vitest-api') {
    return parseVitestApi(source, filePath, 'api', tsIndex)
  }
  if (framework === 'vitest-unit') {
    return parseVitestApi(source, filePath, 'unit', tsIndex)
  }
  if (framework === 'karate') {
    const feature = karateCtx?.getFeature?.(filePath)
    return {
      issues: parseKarate(source, filePath, karateCtx),
      endpoints: [],
      testCount: countTests('karate', source, { karateFeature: feature })
    }
  }
  if (framework === 'cucumber-ts') {
    return {
      issues: parseCucumberSteps(source, filePath),
      endpoints: [],
      testCount: 0
    }
  }
  if (framework === 'rest-assured') {
    const parsedJava = javaIndex?.getParsed?.(filePath) ?? parseJava(source)
    return {
      issues: [],
      endpoints: extractRestAssuredEndpoints(source, filePath, parsedJava),
      testCount: countTests('rest-assured', source, { javaFile: parsedJava })
    }
  }
  if (framework === 'cucumber-java') {
    const parsedJava = javaIndex?.getParsed?.(filePath) ?? parseJava(source)
    const seleniumIssues = parseSeleniumJava(source, filePath, javaIndex, parsedJava)
    const seleniumSleepLines = new Set(
      seleniumIssues.filter(i => i.rule === 'selenium-thread-sleep').map(i => i.line)
    )
    const cucumberIssues = parseCucumberJava(source, filePath, parsedJava)
      .filter(i => !(i.rule === 'cucumber-java-explicit-sleep' && seleniumSleepLines.has(i.line)))
    const endpoints = looksLikeRestAssured(source) ? extractRestAssuredEndpoints(source, filePath, parsedJava) : []
    return {
      issues: [...cucumberIssues, ...seleniumIssues],
      endpoints,
      testCount: 0
    }
  }
  if (framework === 'selenium-java') {
    const parsedJava = javaIndex?.getParsed?.(filePath) ?? parseJava(source)
    const endpoints = looksLikeRestAssured(source) ? extractRestAssuredEndpoints(source, filePath, parsedJava) : []
    return {
      issues: parseSeleniumJava(source, filePath, javaIndex, parsedJava),
      endpoints,
      testCount: countTests('selenium-java', source, { javaFile: parsedJava })
    }
  }
  return { issues: [], endpoints: [], testCount: 0 }
}

function runEndpointsOnly(
  framework: Framework,
  source: string,
  filePath: string
): EndpointCoverage[] {
  if (framework === 'playwright' || framework === 'cypress' || framework === 'vitest-api') {
    const ast = parse(source, { loc: true, range: true, jsx: isJsxFile(filePath) })
    if (framework === 'playwright') return extractPlaywrightEndpoints(source, filePath, ast)
    if (framework === 'cypress') return extractCypressEndpoints(source, filePath, ast)
    return extractVitestEndpoints(source, filePath, ast)
  }
  if (framework === 'rest-assured') return extractRestAssuredEndpoints(source, filePath, parseJava(source))
  if (framework === 'cucumber-java' || framework === 'selenium-java') {
    return looksLikeRestAssured(source) ? extractRestAssuredEndpoints(source, filePath, parseJava(source)) : []
  }
  return []
}

function enrichAndFilter(
  rawIssues: Issue[],
  absolutePath: string,
  sourceLines: string[],
  rootDir: string,
  resolved: ResolvedConfig,
  skipIgnores: boolean,
  skipInlineIgnores: boolean,
  seenFingerprints: Set<string>
): { kept: Issue[]; suppressedCount: number; inlineSuppressedCount: number; inlineMissingReasonCount: number } {
  const relPath = path.relative(realOrResolved(rootDir), realOrResolved(absolutePath)).replace(/\\/g, '/')
  const kept: Issue[] = []
  let suppressedCount = 0
  let inlineSuppressedCount = 0
  let inlineMissingReasonCount = 0
  const directives = skipInlineIgnores ? null : parseInlineDirectives(sourceLines, absolutePath)
  const requireReason = Boolean(resolved.config?.requireIgnoreReason)

  // Assign duplicate-line occurrence ordinals deterministically by line order while preserving legacy hash for #1.
  const orderedIssues = rawIssues
    .map((issue, idx) => ({ issue, idx }))
    .sort((a, b) => a.issue.line - b.issue.line || a.idx - b.idx)
    .map(item => item.issue)
  const occurrences = new Map<string, number>()

  for (const issue of orderedIssues) {
    if (shouldSkipRule(issue.rule, resolved.config)) continue

    const lineContent = sourceLines[issue.line - 1] ?? ''
    const baseFp = fingerprintFor(issue.rule, relPath, lineContent, 1)
    const occ = (occurrences.get(baseFp) ?? 0) + 1
    occurrences.set(baseFp, occ)
    const fp = occ === 1 ? baseFp : fingerprintFor(issue.rule, relPath, lineContent, occ)
    seenFingerprints.add(fp)

    const category = issue.category ?? RULE_REGISTRY[issue.rule]?.category
    const enriched: Issue = {
      ...issue,
      ...(category ? { category } : {}),
      // several rules quote the offending line, so every message is redacted here, whichever rule wrote it
      message: oneLine(redactSecrets(issue.message)),
      ...(issue.suggestion ? { suggestion: oneLine(redactSecrets(issue.suggestion)) } : {}),
      ...(issue.scenarioName ? { scenarioName: oneLine(redactSecrets(issue.scenarioName)) } : {}),
      fingerprint: fp,
      severity: applySeverityOverride(issue.rule, issue.severity, resolved.config)
    }

    if (!skipIgnores && resolved.ignoreSet.has(fp)) {
      suppressedCount++
      continue
    }

    if (directives) {
      const inline = checkInlineSuppression(directives, issue.line, issue.rule, requireReason)
      if (inline.suppressed) {
        inlineSuppressedCount++
        continue
      }
      if (inline.missingReason) {
        inlineMissingReasonCount++
      }
    }

    kept.push(enriched)
  }

  return { kept, suppressedCount, inlineSuppressedCount, inlineMissingReasonCount }
}

export async function analyzeDirectory(dir: string, opts: AnalyzeOptions = {}): Promise<AnalyzeOutcome> {
  const targetStat = opts.rootBoundary ? await lstat(dir) : await stat(dir)
  if (opts.rootBoundary && (targetStat.isSymbolicLink() || (await resolveRealIfInside(dir, opts.rootBoundary)) === null)) {
    return {
      results: [],
      suppressed: 0,
      inlineSuppressed: 0,
      inlineSuppressedMissingReason: 0,
      staleIgnoreFingerprints: [],
      endpoints: [],
      config: {
        configDir: null,
        config: null,
        ignores: null,
        ignoreSet: new Set<string>(),
        fileGlobs: [],
        baselinePath: null,
        configWarnings: []
      },
      truncated: false
    }
  }

  const isSingleFile = targetStat.isFile()
  const baseDir = isSingleFile ? path.dirname(dir) : dir
  const resolved = await loadConfig(baseDir, { stopAt: opts.rootBoundary })
  const fingerprintBase = resolved.configDir
    ? path.dirname(resolved.configDir)
    : (opts.rootBoundary !== undefined
        ? realOrResolved(opts.rootBoundary)
        : (findGitRoot(baseDir) ?? opts.fingerprintRoot ?? baseDir))
  const boundaryDir = opts.rootBoundary ?? path.resolve(fingerprintBase)
  const boundaryReal = await realpath(boundaryDir).catch(() => null)
  const fixtureCache = new Map<string, boolean>()
  const ignoreBaseReal = realOrResolved(fingerprintBase)
  const ignoreBaseAbs = path.resolve(fingerprintBase)
  const ignoreRelFor = (absPath: string, fallbackRel: string): string => {
    const relReal = path.relative(ignoreBaseReal, realOrResolved(absPath)).replace(/\\/g, '/')
    if (relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)) return relReal
    const relAbs = path.relative(ignoreBaseAbs, path.resolve(absPath)).replace(/\\/g, '/')
    if (relAbs && !relAbs.startsWith('..') && !path.isAbsolute(relAbs)) return relAbs
    return fallbackRel.replace(/\\/g, '/')
  }

  const candidates: { framework: Framework; absolutePath: string; relPath: string; size: number }[] = []
  const oversizedResults: AnalysisResult[] = []
  const fileCache = new Map<string, string>()
  let allJavaFiles: string[] = []
  const allTsJsFiles: string[] = []
  let truncated = false

  if (isSingleFile) {
    const fileName = path.basename(dir)
    if (!isFileIgnored(ignoreRelFor(dir, fileName), resolved.fileGlobs)) {
      const { framework, source } = await pickFramework(fileName, dir, targetStat.size, resolved.config, boundaryReal, fixtureCache)
      if (framework === 'oversized') {
        oversizedResults.push({ file: dir, issues: [], parseError: 'skipped: larger than 2 MB' })
      } else if (framework) {
        if (source !== undefined) fileCache.set(dir, source)
        candidates.push({ framework, absolutePath: dir, relPath: fileName, size: targetStat.size })
        if (framework === 'selenium-java' || framework === 'cucumber-java' || framework === 'rest-assured') allJavaFiles = [dir]
        if (looksLikeJsOrTs(fileName) && !/\.d\.[cm]?ts$/i.test(fileName)) allTsJsFiles.push(dir)
      }
    }
  } else if (opts.onlyFiles !== undefined) {
    const limit = opts.maxFiles !== undefined ? Math.max(0, opts.maxFiles) : opts.onlyFiles.length
    if (opts.onlyFiles.length > limit) truncated = true
    for (const absFile of opts.onlyFiles.slice(0, limit)) {
      const rel = path.relative(baseDir, absFile)
      if (inSkippedDir(rel)) continue
      let st: Stats
      try {
        st = await lstat(absFile)
      } catch {
        continue
      }
      if (st.isSymbolicLink() || !st.isFile()) continue
      if (opts.rootBoundary && (await resolveRealIfInside(absFile, opts.rootBoundary)) === null) continue
      const relPath = rel.replace(/\\/g, '/')
      if (isFileIgnored(ignoreRelFor(absFile, relPath), resolved.fileGlobs)) continue
      const { framework, source } = await pickFramework(rel, absFile, st.size, resolved.config, boundaryReal, fixtureCache)
      if (framework === 'oversized') {
        oversizedResults.push({ file: absFile, issues: [], parseError: 'skipped: larger than 2 MB' })
        continue
      }
      if (!framework) continue
      if (source !== undefined) fileCache.set(absFile, source)
      candidates.push({ framework, absolutePath: absFile, relPath, size: st.size })
      if (absFile.endsWith('.java')) allJavaFiles.push(absFile)
      if (looksLikeJsOrTs(rel) && !/\.d\.[cm]?ts$/i.test(rel)) allTsJsFiles.push(absFile)
    }
  } else {
    const hasMax = opts.maxFiles !== undefined
    const limit = hasMax ? Math.max(0, opts.maxFiles as number) : Number.POSITIVE_INFINITY
    const walkedAll = await walkFiles(baseDir, {
      rootBoundary: boundaryDir,
      ...(hasMax ? { maxFiles: limit + 1 } : {})
    })
    if (hasMax && walkedAll.length > limit) truncated = true
    const walked = hasMax ? walkedAll.slice(0, limit) : walkedAll
    for (const { absolutePath, relPath, size } of walked) {
      if (size <= MAX_FILE_BYTES) {
        if (relPath.endsWith('.java')) allJavaFiles.push(absolutePath)
        if (looksLikeJsOrTs(relPath) && !/\.d\.[cm]?ts$/i.test(relPath)) allTsJsFiles.push(absolutePath)
      }
      if (isFileIgnored(ignoreRelFor(absolutePath, relPath), resolved.fileGlobs)) continue
      const { framework, source } = await pickFramework(relPath, absolutePath, size, resolved.config, boundaryReal, fixtureCache)
      if (framework === 'oversized') {
        oversizedResults.push({ file: absolutePath, issues: [], parseError: 'skipped: larger than 2 MB' })
        continue
      }
      if (!framework) continue
      if (source !== undefined) fileCache.set(absolutePath, source)
      candidates.push({ framework, absolutePath, relPath, size })
    }
  }

  const karateFiles = candidates.filter(c => c.framework === 'karate').map(c => c.absolutePath)
  const karateCtx = karateFiles.length > 0 ? await buildKarateContext(karateFiles) : undefined

  const endpointsOnly = opts.endpointsOnly === true
  const javaCandidates = !endpointsOnly && candidates.some(c => c.framework === 'selenium-java' || c.framework === 'cucumber-java' || c.framework === 'rest-assured')
  const javaIndex = javaCandidates
    ? await buildJavaIndex(allJavaFiles)
    : undefined

  const tsCandidateFiles = candidates
    .filter(c => c.framework === 'playwright' || c.framework === 'cypress' || c.framework === 'vitest-api' || c.framework === 'vitest-unit')
    .map(c => c.absolutePath)
  let tsIndex: TsProjectIndex | undefined
  if (!endpointsOnly && tsCandidateFiles.length > 0) {
    // Seed test files and their relative imports FIRST so large monorepos (>2,000 TS files) never evict them.
    const priorityFiles = await resolveRelativeTsImports(tsCandidateFiles, tsCandidateFiles, boundaryDir, fileCache, MAX_TS_INDEX_FILES)
    const merged = new Set<string>(priorityFiles.map(f => path.resolve(f)))
    for (const f of allTsJsFiles) {
      if (merged.size >= MAX_TS_INDEX_FILES) break
      merged.add(path.resolve(f))
    }
    if (merged.size < MAX_TS_INDEX_FILES && (isSingleFile || opts.onlyFiles !== undefined)) {
      const resolvedBase = path.resolve(baseDir)
      const resolvedTmp = path.resolve(os.tmpdir())
      const isSafeProjectDir = resolvedBase !== resolvedTmp && path.dirname(resolvedBase) !== resolvedBase
      if (isSafeProjectDir && !hasSkippedSegment(resolvedBase)) {
        try {
          const dirEntries = await readdir(resolvedBase, { withFileTypes: true })
          for (const ent of dirEntries) {
            if (merged.size >= MAX_TS_INDEX_FILES) break
            if (ent.isFile() && looksLikeJsOrTs(ent.name) && !/\.d\.[cm]?ts$/i.test(ent.name)) {
              merged.add(path.resolve(resolvedBase, ent.name))
            }
          }
        } catch { /* ignore */ }
      }
    }
    const tsIndexFiles = [...merged]
    tsIndex = await buildTsProjectIndex(tsIndexFiles, {
      maxFiles: MAX_TS_INDEX_FILES,
      retainAstFor: new Set(tsCandidateFiles.map(f => path.resolve(f)))
    })
  }

  const seenFingerprints = new Set<string>()
  let totalSuppressed = 0
  let totalInlineSuppressed = 0
  let totalInlineMissingReason = 0
  const fileFilter = opts.fileFilter
  const results: AnalysisResult[] = fileFilter
    ? oversizedResults.filter(r => fileFilter(r.file))
    : [...oversizedResults]
  const parserEndpoints: EndpointCoverage[] = []

  for (const { framework, absolutePath, size } of candidates) {
    if (fileFilter && !fileFilter(absolutePath)) continue
    try {
      // Hostile or generated files (this also runs on cloned third-party repos): skip anything implausibly large.
      if (size > MAX_FILE_BYTES) { results.push({ file: absolutePath, issues: [], parseError: 'skipped: larger than 2 MB' }); continue }
      const source = fileCache.get(absolutePath) ?? await readFile(absolutePath, 'utf-8')
      fileCache.set(absolutePath, source)
      if (endpointsOnly) {
        let parseError: string | undefined
        try {
          const eps = runEndpointsOnly(framework, source, absolutePath)
          if (eps.length > 0) parserEndpoints.push(...eps)
        } catch (err) {
          parseError = oneLine(redactSecrets(err instanceof Error ? err.message : String(err)))
        }
        results.push({ file: absolutePath, issues: [], tests: 0, ...(parseError ? { parseError } : {}) })
        continue
      }
      let parsed: Issue[] = []
      let testCount = 0
      let parseError: string | undefined
      try {
        const out = runParser(framework, source, absolutePath, karateCtx, javaIndex, tsIndex)
        parsed = out.issues
        testCount = out.testCount
        if (out.endpoints.length > 0) parserEndpoints.push(...out.endpoints)
      } catch (err) {
        // the line-based checks below still apply to a file the parser rejects
        parseError = oneLine(redactSecrets(err instanceof Error ? err.message : String(err)))
      }
      const credentialLines = new Set(
        parsed.filter(i => i.rule === 'karate-hardcoded-auth-token').map(i => i.line)
      )
      let hygieneRaw: Issue[] = []
      try {
        hygieneRaw = scanSecurityHygiene(source, { productionDomains: resolved.config?.productionDomains })
      } catch (err) {
        console.error(`testpulse: security-hygiene scan failed for ${path.relative(baseDir, absolutePath)}: ${err instanceof Error ? err.message : err}`)
      }
      const hygiene = hygieneRaw.filter(i => !(i.rule === 'hardcoded-secret' && credentialLines.has(i.line)))
      const raw = [...parsed, ...hygiene, ...scanAiApp(source)]
      const { kept, suppressedCount, inlineSuppressedCount, inlineMissingReasonCount } = enrichAndFilter(
        raw,
        absolutePath,
        source.split(/\r?\n/),
        fingerprintBase,
        resolved,
        opts.skipIgnores ?? false,
        opts.skipInlineIgnores ?? false,
        seenFingerprints
      )
      totalSuppressed += suppressedCount
      totalInlineSuppressed += inlineSuppressedCount
      totalInlineMissingReason += inlineMissingReasonCount
      results.push({ file: absolutePath, issues: kept, tests: testCount, ...(parseError ? { parseError } : {}) })
    } catch (err) {
      results.push({ file: absolutePath, issues: [], parseError: oneLine(redactSecrets(err instanceof Error ? err.message : String(err))) })
    }
  }

  const isPartialScan =
    isSingleFile ||
    opts.onlyFiles !== undefined ||
    opts.fileFilter !== undefined ||
    opts.endpointsOnly === true ||
    truncated
  const staleIgnoreFingerprints: string[] = []
  if (!isPartialScan && resolved.ignores) {
    const ignoreRoot = resolved.configDir ? path.dirname(resolved.configDir) : fingerprintBase
    const inDirScope = createDirectoryScopeMatcher(baseDir, ignoreRoot)
    const failedRelFiles = collectFailedRelFiles(results, ignoreRoot)
    for (const entry of resolved.ignores.ignores) {
      if (!inDirScope(entry.file)) continue
      if (failedRelFiles.size > 0) {
        const normEntryFile = entry.file?.replace(/\\/g, '/').replace(/^\.\//, '')
        if (!normEntryFile || failedRelFiles.has(normEntryFile)) continue
      }
      if (!seenFingerprints.has(entry.fingerprint)) staleIgnoreFingerprints.push(entry.fingerprint)
    }
  }

  const karateEndpoints = karateCtx ? karateCtx.collectAllEndpoints() : []
  const rawEndpoints: EndpointCoverage[] = [
    ...(fileFilter ? karateEndpoints.filter(e => fileFilter(e.file)) : karateEndpoints).map(e => ({
      verb: e.verb,
      path: e.endpoint,
      file: e.file,
      line: e.line,
      scenarioName: e.scenarioName,
      via: e.via,
      kinds: e.kinds,
      status: e.status
    })),
    ...parserEndpoints
  ]

  const endpoints: EndpointCoverage[] = rawEndpoints.map(e => ({
    ...e,
    path: oneLine(redactSecrets(e.path)),
    scenarioName: oneLine(redactSecrets(e.scenarioName))
  }))

  return {
    results,
    suppressed: totalSuppressed,
    inlineSuppressed: totalInlineSuppressed,
    inlineSuppressedMissingReason: totalInlineMissingReason,
    staleIgnoreFingerprints,
    endpoints,
    config: resolved,
    truncated
  }
}

import { lstat, readdir, readFile, realpath, stat } from 'fs/promises'
import os from 'os'
import path from 'path'
import { parsePlaywrightDetailed } from './parsers/playwright.js'
import { parseKarate } from './parsers/karate.js'
import { parseCucumberSteps, looksLikeCucumberStepFile } from './parsers/cucumber-steps.js'
import { parseCucumberJava, looksLikeCucumberJavaStepFile } from './parsers/cucumber-java.js'
import { parseSeleniumJava, looksLikeSeleniumJava } from './parsers/selenium-java.js'
import { parseJava } from './parsers/java-model.js'
import { buildJavaIndex, type JavaProjectIndex } from './parsers/java-project.js'
import { buildTsProjectIndex, type TsProjectIndex } from './parsers/ts-project.js'
import { parseVitestApi, hasHttpApiCall } from './parsers/vitest-api.js'
import { parseCypressDetailed, looksLikeCypress } from './parsers/cypress.js'
import { extractRestAssuredEndpoints, looksLikeRestAssured } from './parsers/rest-assured.js'
import { countTests } from './test-count.js'
import { buildKarateContext, type KarateProjectContext } from './parsers/karate-project.js'
import { scanAiApp } from './rules/ai-app.js'
import { scanSecurityHygiene } from './rules/security-hygiene.js'
import { fingerprintFor } from './utils/fingerprint.js'
import { parseInlineDirectives, checkInlineSuppression } from './utils/inline-ignore.js'
import { redactSecrets } from './utils/redact.js'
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
  /** Optional explicit list of file paths (absolute) to restrict analysis to. */
  onlyFiles?: string[]
  /** Optional workspace boundary; symlinks, imports, and config traversal will not escape it. */
  rootBoundary?: string
}

export interface AnalyzeOutcome {
  results: AnalysisResult[]
  suppressed: number
  inlineSuppressed: number
  inlineSuppressedMissingReason: number
  staleIgnoreFingerprints: string[]
  endpoints: EndpointCoverage[]
  config: ResolvedConfig
}

const TEST_FILENAME_RE = /\.(?:spec|test|e2e|pw|api|int)\.(?:[cm]?[jt]sx?)$/i
const PLAYWRIGHT_IMPORT_RE = /(?:from\s+|require\s*\(\s*)['"]@playwright\/test['"]/
const SUPERTEST_IMPORT_RE = /(?:from\s+|require\s*\(\s*)['"]supertest['"]/
const VITEST_OR_JEST_IMPORT_RE = /(?:from\s+|require\s*\(\s*)['"](?:vitest|@jest\/globals)['"]/
const RELATIVE_IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]|import\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)|require\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g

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

async function readFileWithinLimit(absolutePath: string, size: number): Promise<string | null> {
  if (size > MAX_FILE_BYTES) return null
  try {
    return await readFile(absolutePath, 'utf-8')
  } catch {
    return null
  }
}

async function pickFramework(
  file: string,
  absolutePath: string,
  size: number,
  config?: TestpulseConfig | null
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
      return { framework: (file.endsWith('.spec.ts') || file.endsWith('.spec.tsx')) ? 'playwright' : null }
    }
    if (looksLikeCucumberStepFile(absolutePath, source)) return { framework: 'cucumber-ts', source }

    const isTestFile = TEST_FILENAME_RE.test(file)
    const importsPlaywright = PLAYWRIGHT_IMPORT_RE.test(source)
    if (importsPlaywright && (isTestFile || /\b(?:test|it)\s*(?:\.\s*(?:only|skip|fixme|fail|slow|describe))?\s*\(/.test(source))) {
      return { framework: 'playwright', source }
    }
    if (looksLikeCypress(file, source) && (isTestFile || /\b(?:it|test|describe|context|specify)\s*\(/.test(source))) {
      return { framework: 'cypress', source }
    }
    if (isTestFile) {
      const importsSupertest = SUPERTEST_IMPORT_RE.test(source)
      const importsVitestOrJest = VITEST_OR_JEST_IMPORT_RE.test(source)
      if (importsSupertest) return { framework: 'vitest-api', source }
      if (importsVitestOrJest) {
        if (hasHttpApiCall(source)) return { framework: 'vitest-api', source }
        return { framework: config?.scanUnitTests === true ? 'vitest-unit' : null, ...(config?.scanUnitTests === true ? { source } : {}) }
      }
      if (file.endsWith('.spec.ts') || file.endsWith('.spec.tsx')) return { framework: 'playwright', source }
      if (config?.scanUnitTests === true && /\b(?:describe|it|test)\s*\(/.test(source)) return { framework: 'vitest-unit', source }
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
    const cur = queue.shift()!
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
    return parseCypressDetailed(source, filePath)
  }
  if (framework === 'vitest-api') {
    return parseVitestApi(source, filePath, 'api')
  }
  if (framework === 'vitest-unit') {
    return parseVitestApi(source, filePath, 'unit')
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
  const relPath = path.relative(rootDir, absolutePath).replace(/\\/g, '/')
  const kept: Issue[] = []
  let suppressedCount = 0
  let inlineSuppressedCount = 0
  let inlineMissingReasonCount = 0
  const directives = skipInlineIgnores ? null : parseInlineDirectives(sourceLines, absolutePath)
  const requireReason = Boolean(resolved.config?.requireIgnoreReason)

  for (const issue of rawIssues) {
    if (shouldSkipRule(issue.rule, resolved.config)) continue

    const lineContent = sourceLines[issue.line - 1] ?? ''
    const fp = fingerprintFor(issue.rule, relPath, lineContent)
    seenFingerprints.add(fp)

    const enriched: Issue = {
      ...issue,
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
        baselinePath: null
      }
    }
  }

  const isSingleFile = targetStat.isFile()
  const baseDir = isSingleFile ? path.dirname(dir) : dir
  const resolved = await loadConfig(baseDir, { stopAt: opts.rootBoundary })
  const boundaryDir = opts.rootBoundary ?? path.resolve(baseDir)

  const candidates: { framework: Framework; absolutePath: string; relPath: string; size: number }[] = []
  const oversizedResults: AnalysisResult[] = []
  const fileCache = new Map<string, string>()
  let allJavaFiles: string[] = []
  const allTsJsFiles: string[] = []

  if (isSingleFile) {
    const fileName = path.basename(dir)
    const { framework, source } = await pickFramework(fileName, dir, targetStat.size, resolved.config)
    if (framework === 'oversized') {
      oversizedResults.push({ file: dir, issues: [], parseError: 'skipped: larger than 2 MB' })
    } else if (framework) {
      if (source !== undefined) fileCache.set(dir, source)
      candidates.push({ framework, absolutePath: dir, relPath: fileName, size: targetStat.size })
      if (framework === 'selenium-java' || framework === 'cucumber-java' || framework === 'rest-assured') allJavaFiles = [dir]
      if (looksLikeJsOrTs(fileName) && !/\.d\.[cm]?ts$/i.test(fileName)) allTsJsFiles.push(dir)
    }
  } else if (opts.onlyFiles && opts.onlyFiles.length > 0) {
    for (const absFile of opts.onlyFiles) {
      const rel = path.relative(baseDir, absFile)
      if (inSkippedDir(rel)) continue
      let st
      try {
        st = await lstat(absFile)
      } catch {
        continue
      }
      if (st.isSymbolicLink() || !st.isFile()) continue
      if (opts.rootBoundary && (await resolveRealIfInside(absFile, opts.rootBoundary)) === null) continue
      const relPath = rel.replace(/\\/g, '/')
      if (isFileIgnored(relPath, resolved.fileGlobs)) continue
      const { framework, source } = await pickFramework(rel, absFile, st.size, resolved.config)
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
    const walked = await walkFiles(baseDir, { rootBoundary: opts.rootBoundary })
    for (const { absolutePath, relPath, size } of walked) {
      if (size <= MAX_FILE_BYTES) {
        if (relPath.endsWith('.java')) allJavaFiles.push(absolutePath)
        if (looksLikeJsOrTs(relPath) && !/\.d\.[cm]?ts$/i.test(relPath)) allTsJsFiles.push(absolutePath)
      }
      if (isFileIgnored(relPath, resolved.fileGlobs)) continue
      const { framework, source } = await pickFramework(relPath, absolutePath, size, resolved.config)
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

  const javaCandidates = candidates.some(c => c.framework === 'selenium-java' || c.framework === 'cucumber-java' || c.framework === 'rest-assured')
  const javaIndex = javaCandidates
    ? await buildJavaIndex(allJavaFiles)
    : undefined

  const playwrightFiles = candidates.filter(c => c.framework === 'playwright').map(c => c.absolutePath)
  let tsIndex: TsProjectIndex | undefined
  if (playwrightFiles.length > 0) {
    let tsIndexFiles = allTsJsFiles
    if (isSingleFile || (opts.onlyFiles && opts.onlyFiles.length > 0)) {
      const seedExtra: string[] = [...allTsJsFiles]
      const resolvedBase = path.resolve(baseDir)
      const resolvedTmp = path.resolve(os.tmpdir())
      const isSafeProjectDir = resolvedBase !== resolvedTmp && path.dirname(resolvedBase) !== resolvedBase
      if (isSafeProjectDir && !hasSkippedSegment(resolvedBase)) {
        try {
          const dirEntries = await readdir(resolvedBase, { withFileTypes: true })
          for (const ent of dirEntries) {
            if (seedExtra.length >= MAX_TS_INDEX_FILES) break
            if (ent.isFile() && looksLikeJsOrTs(ent.name) && !/\.d\.[cm]?ts$/i.test(ent.name)) {
              seedExtra.push(path.join(resolvedBase, ent.name))
            }
          }
        } catch { /* ignore */ }
      }
      tsIndexFiles = await resolveRelativeTsImports(playwrightFiles, seedExtra, boundaryDir, fileCache)
    } else {
      tsIndexFiles = await resolveRelativeTsImports(playwrightFiles, allTsJsFiles, boundaryDir, fileCache)
    }
    tsIndex = await buildTsProjectIndex(tsIndexFiles, { maxFiles: MAX_TS_INDEX_FILES })
  }

  const seenFingerprints = new Set<string>()
  let totalSuppressed = 0
  let totalInlineSuppressed = 0
  let totalInlineMissingReason = 0
  const results: AnalysisResult[] = [...oversizedResults]
  const parserEndpoints: EndpointCoverage[] = []

  for (const { framework, absolutePath, size } of candidates) {
    try {
      // Hostile or generated files (this also runs on cloned third-party repos): skip anything implausibly large.
      if (size > MAX_FILE_BYTES) { results.push({ file: absolutePath, issues: [], parseError: 'skipped: larger than 2 MB' }); continue }
      const source = fileCache.get(absolutePath) ?? await readFile(absolutePath, 'utf-8')
      fileCache.set(absolutePath, source)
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
        baseDir,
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

  const staleIgnoreFingerprints: string[] = []
  if (resolved.ignores) {
    for (const entry of resolved.ignores.ignores) {
      if (!seenFingerprints.has(entry.fingerprint)) staleIgnoreFingerprints.push(entry.fingerprint)
    }
  }

  const endpoints: EndpointCoverage[] = karateCtx
    ? karateCtx.collectAllEndpoints().map(e => ({
        verb: e.verb,
        path: e.endpoint,
        file: e.file,
        line: e.line,
        scenarioName: e.scenarioName,
        via: e.via,
        kinds: e.kinds,
        status: e.status
      }))
    : []

  endpoints.push(...parserEndpoints)

  return {
    results,
    suppressed: totalSuppressed,
    inlineSuppressed: totalInlineSuppressed,
    inlineSuppressedMissingReason: totalInlineMissingReason,
    staleIgnoreFingerprints,
    endpoints,
    config: resolved
  }
}

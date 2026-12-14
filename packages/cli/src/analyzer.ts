import { readdir, readFile, stat } from 'fs/promises'
import path from 'path'
import { parsePlaywrightDetailed } from './parsers/playwright.js'
import { parseKarate } from './parsers/karate.js'
import { parseCucumberSteps, looksLikeCucumberStepFile } from './parsers/cucumber-steps.js'
import { parseCucumberJava, looksLikeCucumberJavaStepFile } from './parsers/cucumber-java.js'
import { parseSeleniumJava, looksLikeSeleniumJava } from './parsers/selenium-java.js'
import { parseJava } from './parsers/java-model.js'
import { buildJavaIndex, type JavaProjectIndex } from './parsers/java-project.js'
import { countTests } from './test-count.js'
import { buildKarateContext, type KarateProjectContext } from './parsers/karate-project.js'
import { scanAiApp } from './rules/ai-app.js'
import { scanSecurityHygiene } from './rules/security-hygiene.js'
import { fingerprintFor } from './utils/fingerprint.js'
import { parseInlineDirectives, checkInlineSuppression } from './utils/inline-ignore.js'
import { redactSecrets } from './utils/redact.js'
import { oneLine } from './utils/text.js'
import {
  loadConfig,
  isFileIgnored,
  shouldSkipRule,
  applySeverityOverride,
  type ResolvedConfig
} from './utils/config.js'
import type { AnalysisResult, EndpointCoverage, Issue } from './types.js'

const MAX_FILE_BYTES = 2 * 1024 * 1024

/** Installed dependencies, version control and build or report output: not the project's own tests. */
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'playwright-report', 'test-results'])
const inSkippedDir = (relPath: string) => relPath.split(/[\\/]/).slice(0, -1).some(part => SKIPPED_DIRS.has(part))

type Framework = 'playwright' | 'karate' | 'cucumber-ts' | 'cucumber-java' | 'selenium-java' | null

export interface AnalyzeOptions {
  skipIgnores?: boolean
  skipInlineIgnores?: boolean
  /** Optional explicit list of file paths (absolute) to restrict analysis to. */
  onlyFiles?: string[]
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

function looksLikeJsOrTs(file: string): boolean {
  return /\.(ts|tsx|js|mjs|cjs)$/.test(file)
}

async function pickFramework(file: string, absolutePath: string): Promise<Framework> {
  if (file.endsWith('.spec.ts') || file.endsWith('.spec.tsx')) return 'playwright'
  if (file.endsWith('.feature')) return 'karate'
  if (file.endsWith('.java')) {
    try {
      const source = await readFile(absolutePath, 'utf-8')
      if (looksLikeCucumberJavaStepFile(absolutePath, source)) return 'cucumber-java'
      if (looksLikeSeleniumJava(source) || /@(?:org\.testng\.annotations\.)?Test\b/.test(source) && /\b\w{0,80}Page\w{0,80}\s{0,20}\./.test(source)) return 'selenium-java'
    } catch { /* ignore */ }
    return null
  }
  if (looksLikeJsOrTs(file)) {
    try {
      const source = await readFile(absolutePath, 'utf-8')
      if (looksLikeCucumberStepFile(absolutePath, source)) return 'cucumber-ts'
      // Other test-file naming (`login.e2e.ts`, `login.test.ts`, `.spec.js`): only when the file itself imports Playwright,
      // so jest/vitest unit tests with the same suffix are left alone.
      if (/\.(?:spec|test|e2e|pw)\.(?:[cm]?[jt]sx?)$/.test(file) && /(?:from\s+|require\s*\(\s*)['"]@playwright\/test['"]/.test(source)) return 'playwright'
    } catch { /* ignore */ }
    return null
  }
  return null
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
  javaIndex?: JavaProjectIndex
): ParsedFileOutcome {
  if (framework === 'playwright') {
    return parsePlaywrightDetailed(source, filePath)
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
  if (framework === 'cucumber-java') {
    const parsedJava = javaIndex?.getParsed?.(filePath) ?? parseJava(source)
    const seleniumIssues = parseSeleniumJava(source, filePath, javaIndex, parsedJava)
    const seleniumSleepLines = new Set(
      seleniumIssues.filter(i => i.rule === 'selenium-thread-sleep').map(i => i.line)
    )
    const cucumberIssues = parseCucumberJava(source, filePath, parsedJava)
      .filter(i => !(i.rule === 'cucumber-java-explicit-sleep' && seleniumSleepLines.has(i.line)))
    return {
      issues: [...cucumberIssues, ...seleniumIssues],
      endpoints: [],
      testCount: 0
    }
  }
  if (framework === 'selenium-java') {
    const parsedJava = javaIndex?.getParsed?.(filePath) ?? parseJava(source)
    return {
      issues: parseSeleniumJava(source, filePath, javaIndex, parsedJava),
      endpoints: [],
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
  const targetStat = await stat(dir)
  const isSingleFile = targetStat.isFile()
  const baseDir = isSingleFile ? path.dirname(dir) : dir
  const resolved = await loadConfig(baseDir)

  const candidates: { framework: Framework; absolutePath: string; relPath: string }[] = []
  let allJavaFiles: string[] = []

  if (isSingleFile) {
    const fileName = path.basename(dir)
    const framework = await pickFramework(fileName, dir)
    if (framework) {
      candidates.push({ framework, absolutePath: dir, relPath: fileName })
      if (framework === 'selenium-java' || framework === 'cucumber-java') allJavaFiles = [dir]
    }
  } else if (opts.onlyFiles && opts.onlyFiles.length > 0) {
    for (const absFile of opts.onlyFiles) {
      const rel = path.relative(baseDir, absFile)
      if (inSkippedDir(rel)) continue
      const framework = await pickFramework(rel, absFile)
      if (!framework) continue
      const relPath = rel.replace(/\\/g, '/')
      if (isFileIgnored(relPath, resolved.fileGlobs)) continue
      candidates.push({ framework, absolutePath: absFile, relPath })
      if (absFile.endsWith('.java')) allJavaFiles.push(absFile)
    }
  } else {
    const entries = (await readdir(baseDir, { recursive: true })).filter(e => !inSkippedDir(String(e)))
    for (const rel of entries) {
      if (typeof rel !== 'string') continue
      const absolutePath = path.join(baseDir, rel)
      if (rel.endsWith('.java')) allJavaFiles.push(absolutePath)
      const framework = await pickFramework(rel, absolutePath)
      if (!framework) continue
      const relPath = path.relative(baseDir, absolutePath).replace(/\\/g, '/')
      if (isFileIgnored(relPath, resolved.fileGlobs)) continue
      candidates.push({ framework, absolutePath, relPath })
    }
  }

  const karateFiles = candidates.filter(c => c.framework === 'karate').map(c => c.absolutePath)
  const karateCtx = karateFiles.length > 0 ? await buildKarateContext(karateFiles) : undefined

  const javaCandidates = candidates.some(c => c.framework === 'selenium-java' || c.framework === 'cucumber-java')
  const javaIndex = javaCandidates
    ? await buildJavaIndex(allJavaFiles)
    : undefined

  const seenFingerprints = new Set<string>()
  let totalSuppressed = 0
  let totalInlineSuppressed = 0
  let totalInlineMissingReason = 0
  const results: AnalysisResult[] = []
  const playwrightEndpoints: EndpointCoverage[] = []

  for (const { framework, absolutePath } of candidates) {
    try {
      // Hostile or generated files (this also runs on cloned third-party repos): skip anything implausibly large.
      if ((await stat(absolutePath)).size > MAX_FILE_BYTES) { results.push({ file: absolutePath, issues: [], parseError: 'skipped: larger than 2 MB' }); continue }
      const source = await readFile(absolutePath, 'utf-8')
      let parsed: Issue[] = []
      let testCount = 0
      let parseError: string | undefined
      try {
        const out = runParser(framework, source, absolutePath, karateCtx, javaIndex)
        parsed = out.issues
        testCount = out.testCount
        if (out.endpoints.length > 0) playwrightEndpoints.push(...out.endpoints)
      } catch (err) {
        // the line-based checks below still apply to a file the parser rejects
        parseError = oneLine(err instanceof Error ? err.message : String(err))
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
      results.push({ file: absolutePath, issues: [], parseError: oneLine(err instanceof Error ? err.message : String(err)) })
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

  endpoints.push(...playwrightEndpoints)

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

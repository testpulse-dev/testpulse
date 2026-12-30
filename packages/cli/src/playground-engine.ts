import { parsePlaywrightDetailed } from './parsers/playwright.js'
import { parseKarate, parseFeature, isIgnored } from './parsers/karate.js'
import { scanSecurityHygiene } from './rules/security-hygiene.js'
import { scanAiApp } from './rules/ai-app.js'
import { computeScore, type Grade } from './scoring.js'
import { RULE_REGISTRY } from './rule-registry.js'
import { redactSecrets } from './utils/redact.js'
import { oneLine } from './utils/text.js'
import { parseInlineDirectives, checkInlineSuppression } from './utils/inline-ignore.js'
import type { Issue } from './types.js'

export type PlaygroundFramework = 'auto' | 'playwright' | 'karate'

export interface PlaygroundResult {
  framework: 'playwright' | 'karate'
  score: number
  grade: Grade
  tests: number
  counts: { critical: number; warning: number; info: number; total: number }
  issues: Array<Issue & { description?: string }>
  parseError?: string
}

const KARATE_FILE_RE = /^[ \t]*(?:@[\w.-]+[ \t]+){0,20}(?:Feature|Scenario(?: Outline)?|Background)[ \t]*:/m
const KARATE_STEP_RE = /^[ \t]*\*[ \t]+(?:url|def|path|method|request|match|status|configure|print)\b/m

function detectFramework(source: string, requested?: PlaygroundFramework, fileName?: string): 'playwright' | 'karate' {
  if (requested === 'playwright' || requested === 'karate') return requested
  if (fileName) {
    if (fileName.endsWith('.feature')) return 'karate'
    if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(fileName)) return 'playwright'
  }
  if (KARATE_FILE_RE.test(source) || KARATE_STEP_RE.test(source)) return 'karate'
  return 'playwright'
}

export function analyzeSourceForPlayground(
  source: string,
  opts?: { framework?: PlaygroundFramework; fileName?: string }
): PlaygroundResult {
  const framework = detectFramework(source, opts?.framework, opts?.fileName)
  const filePath = opts?.fileName ?? (framework === 'karate' ? 'playground.feature' : 'playground.spec.ts')

  let parsedIssues: Issue[] = []
  let tests = 0
  let parseError: string | undefined

  try {
    if (framework === 'karate') {
      const feature = parseFeature(source)
      tests = feature.scenarios.filter(s => !isIgnored(s, feature)).length
      parsedIssues = parseKarate(source, filePath)
    } else {
      const detailed = parsePlaywrightDetailed(source, filePath)
      parsedIssues = detailed.issues
      tests = detailed.testCount
    }
  } catch (err) {
    parseError = oneLine(redactSecrets(err instanceof Error ? err.message : String(err)))
  }

  const credentialLines = new Set(
    parsedIssues.filter(i => i.rule === 'karate-hardcoded-auth-token').map(i => i.line)
  )

  let hygieneRaw: Issue[] = []
  try {
    hygieneRaw = scanSecurityHygiene(source)
  } catch {
    // keep playground resilient on unusual input
  }
  const hygiene = hygieneRaw.filter(i => !(i.rule === 'hardcoded-secret' && credentialLines.has(i.line)))

  let aiAppRaw: Issue[] = []
  try {
    aiAppRaw = scanAiApp(source)
  } catch {
    // keep playground resilient
  }

  const rawIssues = [...parsedIssues, ...hygiene, ...aiAppRaw]
  const sourceLines = source.split(/\r?\n/)
  const directives = parseInlineDirectives(sourceLines, filePath)

  const issues: Array<Issue & { description?: string }> = []
  for (const issue of rawIssues) {
    const meta = RULE_REGISTRY[issue.rule]
    if (meta?.defaultOff) continue

    const inline = checkInlineSuppression(directives, issue.line, issue.rule, false)
    if (inline.suppressed) continue

    const category = issue.category ?? meta?.category
    issues.push({
      ...issue,
      ...(category ? { category } : {}),
      message: oneLine(redactSecrets(issue.message)),
      ...(issue.suggestion ? { suggestion: oneLine(redactSecrets(issue.suggestion)) } : {}),
      ...(issue.scenarioName ? { scenarioName: oneLine(redactSecrets(issue.scenarioName)) } : {}),
      ...(meta?.description ? { description: meta.description } : {})
    })
  }

  issues.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule))

  let critical = 0
  let warning = 0
  let info = 0
  for (const issue of issues) {
    if (issue.severity === 'critical') critical++
    else if (issue.severity === 'warning') warning++
    else info++
  }

  const scoreResult = computeScore({
    tests,
    files: 1,
    cleanFiles: issues.length === 0 && !parseError ? 1 : 0,
    critical,
    warning,
    info,
    parseErrors: parseError ? 1 : 0
  })

  return {
    framework,
    score: scoreResult.score,
    grade: scoreResult.grade,
    tests,
    counts: {
      critical,
      warning,
      info,
      total: issues.length
    },
    issues,
    ...(parseError ? { parseError } : {})
  }
}

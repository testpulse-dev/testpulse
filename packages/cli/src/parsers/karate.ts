import type { Issue } from '../types.js'
import type { KarateProjectContext } from './karate-project.js'
import { karateNoAssertion } from '../rules/karate-no-assertion.js'
import { karateGenericScenarioName } from '../rules/karate-generic-scenario-name.js'
import { karateExplicitSleep } from '../rules/karate-explicit-sleep.js'
import { karateHardcodedLocalhostUrl } from '../rules/karate-hardcoded-localhost-url.js'
import { karatePrintInTest } from '../rules/karate-print-in-test.js'
import { karateEmptyScenario } from '../rules/karate-empty-scenario.js'
import { karateRepeatedSetup } from '../rules/karate-repeated-setup.js'
import { karateUncheckedHttpCall } from '../rules/karate-unchecked-http-call.js'
import { karateDuplicateScenario } from '../rules/karate-duplicate-scenario.js'
import { karateDataVariationDuplicate } from '../rules/karate-data-variation-duplicate.js'
import { karateEndpointCoverageOverlap } from '../rules/karate-endpoint-coverage-overlap.js'
import { karateDuplicateAssertion } from '../rules/karate-duplicate-assertion.js'
import { karateHardcodedAuthToken } from '../rules/karate-hardcoded-auth-token.js'
import { karateStatusOnlySuccess } from '../rules/karate-status-only-success.js'
import { karateHardcodedUuid } from '../rules/karate-hardcoded-uuid.js'
import { karateConfigureRetryInScenario } from '../rules/karate-configure-retry-in-scenario.js'
import { karateExcessiveRetryWindow } from '../rules/karate-excessive-retry-window.js'
import { karateRetryPlusSleep } from '../rules/karate-retry-plus-sleep.js'

export interface KarateStep {
  keyword: string
  text: string
  line: number
  docString?: string
}

export interface KarateScenario {
  name: string
  line: number
  tags: string[]
  steps: KarateStep[]
}

export interface KarateFeature {
  name: string | null
  tags: string[]
  backgroundSteps: KarateStep[]
  scenarios: KarateScenario[]
}

const IGNORED_TAG = '@ignore'

const KARATE_DSL_SIGNAL = /(?:^|\r?\n)[ \t]*\*[ \t]+(?:def|set|call(?:once)?|match|configure|print|table)[ \t]+|\b(?:url|path|method|request|status|responseStatus)[ \t]+['"\d]|classpath:|\bkarate\.\w+\s*\(|#\(\w+\)/

export function detectGherkinFlavour(source: string): 'karate' | 'cucumber' {
  return KARATE_DSL_SIGNAL.test(source) ? 'karate' : 'cucumber'
}

/**
 * Count unquoted `"""` docstring delimiters on a line outside single/double quoted string literals
 * and trailing `#` / `//` comments so `* def q = '"""'` or `# comment """` never opens `inDocstring`.
 */
function findUnquotedTripleQuotes(line: string): { count: number; lastIdx: number } {
  let count = 0
  let lastIdx = -1
  let i = 0
  const n = line.length
  while (i < n) {
    const c = line[i]
    if (c === "'") {
      i++
      while (i < n && line[i] !== "'") {
        if (line[i] === '\\' && i + 1 < n) { i += 2; continue }
        i++
      }
      if (i < n) i++
      continue
    }
    if (c === '"' && line.startsWith('"""', i)) {
      count++
      lastIdx = i
      i += 3
      continue
    }
    if (c === '"') {
      i++
      while (i < n && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < n) { i += 2; continue }
        i++
      }
      if (i < n) i++
      continue
    }
    if (c === '#' && line[i + 1] !== '(' && (i === 0 || /\s/.test(line[i - 1]))) {
      break
    }
    if (c === '/' && line[i + 1] === '/') {
      break
    }
    i++
  }
  return { count, lastIdx }
}

export function parseFeature(source: string): KarateFeature {
  const lines = source.split(/\r?\n/)
  const feature: KarateFeature = { name: null, tags: [], backgroundSteps: [], scenarios: [] }
  let current: KarateScenario | null = null
  let lastStep: KarateStep | null = null
  let pendingTags: string[] = []
  let ruleTags: string[] = []
  let inDocstring = false
  let docStep: KarateStep | null = null
  let docLines: string[] = []
  let inExamples = false
  let inBackground = false

  const attachDocString = (step: KarateStep | null, body: string) => {
    if (!step) return
    step.docString = step.docString !== undefined ? `${step.docString}\n${body}` : body
  }
  const closeDocString = () => {
    attachDocString(docStep, docLines.join('\n'))
    inDocstring = false
    docStep = null
    docLines = []
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()

    if (inDocstring) {
      if (trimmed.startsWith('"""')) {
        closeDocString()
        continue
      }
      if ((trimmed.split('"""').length - 1) % 2 === 1) {
        const closeIdx = raw.lastIndexOf('"""')
        if (closeIdx > 0) docLines.push(raw.slice(0, closeIdx))
        closeDocString()
        continue
      }
      docLines.push(raw)
      continue
    }

    if (!trimmed || trimmed.startsWith('#')) continue

    if (trimmed.startsWith('"""')) {
      if ((trimmed.split('"""').length - 1) % 2 === 1) {
        inDocstring = true
        docStep = lastStep
        docLines = []
        const afterOpen = trimmed.slice(3)
        if (afterOpen) docLines.push(afterOpen)
      } else {
        const first = trimmed.indexOf('"""')
        const last = trimmed.lastIndexOf('"""')
        if (last > first) attachDocString(lastStep, trimmed.slice(first + 3, last))
      }
      continue
    }

    if (trimmed.startsWith('@')) {
      pendingTags.push(...trimmed.split(/\s+/).filter(t => t.startsWith('@')))
      continue
    }

    const featureMatch = /^Feature:\s*(.*)$/.exec(trimmed)
    if (featureMatch) {
      feature.name = featureMatch[1]
      feature.tags = pendingTags
      pendingTags = []
      ruleTags = []
      lastStep = null
      inBackground = false
      continue
    }

    if (/^Rule:\s*(.*)$/.test(trimmed)) {
      current = null
      lastStep = null
      ruleTags = pendingTags
      pendingTags = []
      inExamples = false
      inBackground = false
      continue
    }

    const scenarioMatch = /^(?:Scenario(?: Outline| Template)?|Example):\s*(.*)$/.exec(trimmed)
    if (scenarioMatch) {
      const tags = ruleTags.length > 0 ? [...new Set([...ruleTags, ...pendingTags])] : pendingTags
      current = { name: scenarioMatch[1], line: i + 1, tags, steps: [] }
      feature.scenarios.push(current)
      lastStep = null
      pendingTags = []
      inExamples = false
      inBackground = false
      continue
    }

    if (/^Examples:/.test(trimmed)) {
      lastStep = null
      pendingTags = []
      inExamples = true
      inBackground = false
      continue
    }

    if (/^Background:/.test(trimmed)) {
      current = null
      lastStep = null
      pendingTags = []
      inExamples = false
      inBackground = true
      continue
    }

    if (inExamples && trimmed.startsWith('|')) continue

    if (current || inBackground) {
      const stepMatch = /^(Given|When|Then|And|But|\*)\s+(.*)$/.exec(trimmed)
      if (stepMatch) {
        const step: KarateStep = { keyword: stepMatch[1], text: stepMatch[2], line: i + 1 }
        if (current) current.steps.push(step)
        else feature.backgroundSteps.push(step)
        lastStep = step
      }
    }

    if (raw.includes('"""')) {
      const { count, lastIdx } = findUnquotedTripleQuotes(raw)
      if (count % 2 === 1 && lastIdx !== -1) {
        inDocstring = true
        docStep = lastStep
        docLines = []
        const afterOpen = raw.slice(lastIdx + 3)
        if (afterOpen) docLines.push(afterOpen)
      }
    }
  }

  return feature
}

export function isIgnored(scenario: KarateScenario, feature: KarateFeature): boolean {
  return feature.tags.includes(IGNORED_TAG) || scenario.tags.includes(IGNORED_TAG)
}

export function parseKarate(source: string, filePath: string, ctx?: KarateProjectContext): Issue[] {
  const flavour = detectGherkinFlavour(source)
  const feature = ctx?.getFeature?.(filePath) ?? parseFeature(source)
  const issues: Issue[] = []

  for (const scenario of feature.scenarios) {
    const isHelper = isIgnored(scenario, feature)
    const scenarioIssues: Issue[] = []

    scenarioIssues.push(...karateEmptyScenario(scenario))
    scenarioIssues.push(...karateDuplicateScenario(scenario, filePath, ctx, isHelper))
    scenarioIssues.push(...karateDataVariationDuplicate(scenario, filePath, ctx, isHelper))
    scenarioIssues.push(...karateHardcodedAuthToken(scenario))

    if (!isHelper) {
      scenarioIssues.push(...karateGenericScenarioName(scenario))
      scenarioIssues.push(...karateHardcodedLocalhostUrl(scenario))
    }

    if (flavour === 'karate') {
      scenarioIssues.push(...karateHardcodedUuid(scenario))
      scenarioIssues.push(...karateStatusOnlySuccess(scenario, filePath))
      scenarioIssues.push(...karateExplicitSleep(scenario))
      scenarioIssues.push(...karatePrintInTest(scenario))
      scenarioIssues.push(...karateEndpointCoverageOverlap(scenario, filePath, ctx))
      scenarioIssues.push(...karateDuplicateAssertion(scenario))
      scenarioIssues.push(...karateConfigureRetryInScenario(scenario))
      scenarioIssues.push(...karateExcessiveRetryWindow(scenario))
      scenarioIssues.push(...karateRetryPlusSleep(scenario))

      if (!isHelper) {
        scenarioIssues.push(...karateNoAssertion(scenario, filePath, ctx))
        scenarioIssues.push(...karateUncheckedHttpCall(scenario, filePath, ctx))
      }
    }

    for (const issue of scenarioIssues) issue.scenarioName = scenario.name
    issues.push(...scenarioIssues)
  }

  issues.push(...karateRepeatedSetup(feature))

  return issues
}

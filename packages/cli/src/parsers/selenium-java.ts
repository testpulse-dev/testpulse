import type { Issue } from '../types.js'
import { isJavaMethodDisabled, parseJava, lineIndex, type JavaFile, type JavaMethod } from './java-model.js'
import type { JavaProjectIndex } from './java-project.js'

const TEST_ANNOTATIONS = new Set(['Test', 'ParameterizedTest', 'RepeatedTest', 'TestFactory'])
const STEP_ANNOTATIONS = new Set(['Given', 'When', 'Then', 'And', 'But'])

const TAUTOLOGY_RE = /\b(?:assertTrue\s{0,40}\(\s{0,40}(?:"[^"\n]{0,2000}"\s{0,40},\s{0,40})?true(?:\s{0,40},\s{0,40}"[^"\n]{0,2000}")?\s{0,40}\)|assertFalse\s{0,40}\(\s{0,40}(?:"[^"\n]{0,2000}"\s{0,40},\s{0,40})?false(?:\s{0,40},\s{0,40}"[^"\n]{0,2000}")?\s{0,40}\)|assertThat\s{0,40}\(\s{0,40}true\s{0,40}\)\s{0,40}\.\s{0,40}isTrue\s{0,40}\(\s{0,40}\)|assertThat\s{0,40}\(\s{0,40}false\s{0,40}\)\s{0,40}\.\s{0,40}isFalse\s{0,40}\(\s{0,40}\)|assertEquals\s{0,40}\(\s{0,40}([\p{ID_Continue}.$]{1,200})\s{0,40},\s{0,40}\1\s{0,40}\)|assertEquals\s{0,40}\(\s{0,40}"[^"\n]{0,2000}"\s{0,40},\s{0,40}([\p{ID_Continue}.$]{1,200})\s{0,40},\s{0,40}\2\s{0,40}\)|assertEquals\s{0,40}\(\s{0,40}([\p{ID_Continue}.$]{1,200})\s{0,40},\s{0,40}\3\s{0,40},\s{0,40}"[^"\n]{0,2000}"\s{0,40}\))/gu
const JAVA_LIT_SOURCE = /(?:"[^"\n]{0,2000}"|'[^'\n]{1,10}')/.source
const LITERAL_EQUALS_RE = new RegExp(
  `\\bassertEquals\\s{0,40}\\(\\s{0,40}(${JAVA_LIT_SOURCE})\\s{0,40},\\s{0,40}(${JAVA_LIT_SOURCE})(?:\\s{0,40},\\s{0,40}(${JAVA_LIT_SOURCE}))?\\s{0,40}\\)`,
  'gd'
)

function blankDisabledRanges(masked: string, ranges?: Array<[number, number]>): string {
  if (!ranges || ranges.length === 0) return masked
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = []
  for (const [s, e] of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && s <= prev[1]) prev[1] = Math.max(prev[1], e)
    else merged.push([s, e])
  }
  const parts: string[] = []
  let cursor = 0
  for (const [s, e] of merged) {
    if (s > cursor) parts.push(masked.slice(cursor, s))
    parts.push(masked.slice(s, e).replace(/[^\r\n]/g, ' '))
    cursor = e
  }
  if (cursor < masked.length) parts.push(masked.slice(cursor))
  return parts.join('')
}

/** Source mentions Selenium or something that is clearly a browser-driving test. */
export function looksLikeSeleniumJava(source: string): boolean {
  return /org\.openqa\.selenium|com\.codeborne\.selenide|\bWebDriver\b|\bRemoteWebDriver\b/.test(source)
}

/** An assertion, a wait that fails on timeout, or a helper whose name says it checks something. */
const DIRECT_ASSERTION = /\b(?:assert\w*|fail|expect\w*|should\w*)\s*\(|\b(?:Assertions?|SoftAssert|Assume)\b|\.\s*(?:should\w*|assertAll)\s*\(/
/** Helper calls whose NAME says they check something; trusted unless the project's own definition shows it does not. */
const NAMED_CHECK = /(?:\b(\w+)\s*\.\s*)?\b((?:verify|validate|ensure|check|confirm|assert|expect)[A-Z_]\w*)\s*\(/g
export const ASSERTION_CALL = /\b(?:assert\w*|fail|expect\w*|should\w*)\s*\(|\b(?:Assertions?|SoftAssert|Assume)\b|\.\s*(?:should\w*|assertAll)\s*\(|\b(?:verify|validate|ensure|check|confirm|assert|expect)[A-Z_]\w*\s*\(/
export const WAIT_CALL = /\.\s*until\s*\(|\bwaitFor\w*\s*\(|\bwaitUntil\w*\s*\(/
/** Calls into project code (page objects, step helpers) that may assert on their own. */
const PROJECT_CALL = /\b\w{0,80}(?:[Pp]age|[Ss]teps?|[Hh]elpers?|[Uu]tils?|[Ii]mpl|[Ss]ervice|[Aa]ctions?)\w{0,80}\s{0,20}\.\s{0,20}\w{1,200}\s{0,20}\(|\bnew\s{1,20}\w{0,80}Page\w{0,80}\s{0,20}\(/

/** Names that announce a "does not throw" smoke test: the absence of an exception is the whole point. */
export const NO_THROW_NAME = /(?:not|no)(?:Throw|Fail|Choke|Crash|Error|Exception)|doe?s?Nothing|\bnoop\b|smoke/i

function assertsWithSameClassFallback(
  index: JavaProjectIndex,
  className: string | null,
  method: string
): 'yes' | 'no' | 'unknown' {
  if (className) {
    const sameCls = index.asserts(className, method)
    if (sameCls !== 'unknown') return sameCls
  }
  return index.asserts(null, method)
}

function hasAssertion(m: JavaMethod, className: string | null, types: Map<string, string>, index?: JavaProjectIndex): boolean {
  if (NO_THROW_NAME.test(m.name)) return true
  if (m.body.trim() === '') return true                 // empty body: reported by cucumber-java-empty-step-body, not here
  if (/\bthrow\s+new\b/.test(m.body)) return true       // fails on purpose (abort/skip/not-implemented steps)
  if (/expected(?:Exceptions)?\s*=/.test(m.annotationText)) return true
  if (DIRECT_ASSERTION.test(m.body) || WAIT_CALL.test(m.body)) return true
  for (const c of m.body.matchAll(NAMED_CHECK)) {
    if (!index) return true
    const verdict = c[1]
      ? index.asserts(types.get(c[1]) ?? (/^[A-Z]/.test(c[1]) ? c[1] : null), c[2])
      : assertsWithSameClassFallback(index, className, c[2])
    if (verdict !== 'no') return true // asserts, or defined outside the scanned sources: trust the name
  }
  return false
}

/** Receiver variable -> declared type, from field/local declarations and `x = new T(...)` in the whole file. */
export function receiverTypes(masked: string): Map<string, string> {
  const types = new Map<string, string>()
  for (const m of masked.matchAll(/\b([A-Z]\w*)(?:<[^>]{0,200}>)?\s{1,200}(\w{1,200})\s{0,200}(?:=|;|,|\))/g)) types.set(m[2], m[1])
  for (const m of masked.matchAll(/\b(\w+)\s*=\s*new\s+([A-Z]\w*)\s*\(/g)) types.set(m[1], m[2])
  return types
}

interface ProjectCalls { asserting: boolean; resolvedNone: string[] }

/** What the project's own page-object/helper methods called from this body do about assertions. */
function resolveProjectCalls(
  body: string,
  className: string | null,
  types: Map<string, string>,
  index: JavaProjectIndex
): ProjectCalls {
  const out: ProjectCalls = { asserting: false, resolvedNone: [] }
  for (const c of body.matchAll(/\b(\w+)\s*\.\s*(\w+)\s*\(/g)) {
    const recv = c[1]
    const cls = types.get(recv) ?? (/^[A-Z]/.test(recv) ? recv : null)
    const verdict = index.asserts(cls, c[2])
    if (verdict === 'yes') out.asserting = true
    else if (verdict === 'no') out.resolvedNone.push(`${recv}.${c[2]}()`)
  }
  for (const c of body.matchAll(/(?<![\w.])(\w+)\s*\(/g)) { // unqualified helper in the same class
    if (['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'super', 'this'].includes(c[1])) continue
    const verdict = assertsWithSameClassFallback(index, className, c[1])
    if (verdict === 'yes') out.asserting = true
  }
  return out
}

export function parseSeleniumJava(source: string, filePath: string, index?: JavaProjectIndex, parsed?: JavaFile): Issue[] {
  const file = parsed ?? index?.getParsed?.(filePath) ?? parseJava(source)
  const issues: Issue[] = []
  const selenium = looksLikeSeleniumJava(source)
  const types = receiverTypes(file.masked)

  for (const m of file.methods) {
    if (isJavaMethodDisabled(m)) continue
    const isTest = m.annotations.some(a => TEST_ANNOTATIONS.has(a))
    const thenStep = m.annotations.includes('Then')
    if (!isTest && !thenStep) continue
    if (isTest && !selenium && !PROJECT_CALL.test(m.body)) continue // plain unit tests are out of scope
    if (hasAssertion(m, file.className, types, index)) continue
    const callsProject = PROJECT_CALL.test(m.body)
    const what = thenStep ? `Then step "${m.name}"` : `Test "${m.name}"`
    let message = callsProject
      ? `${what} has no visible assertion: it only calls page objects/helpers; verify they assert, or add one`
      : `${what} has no assertion or fail-on-timeout wait: it passes whenever nothing throws`
    if (index) {
      const r = resolveProjectCalls(m.body, file.className, types, index)
      if (r.asserting) continue // a project method it calls asserts (directly or through other project methods)
      if (r.resolvedNone.length > 0) {
        const shown = [...new Set(r.resolvedNone)].slice(0, 3).join(', ')
        message = `${what} has no assertion, and none of the project methods it calls (${shown}) contains one or a fail-on-timeout wait`
      }
    }
    issues.push({
      rule: 'selenium-no-assertion',
      severity: 'warning',
      message,
      line: m.line,
      category: 'ai-slop',
      suggestion: 'Assert on the outcome (assertEquals / assertThat / a verifyX() that asserts), not just on the absence of an exception'
    })
  }

  // File-level checks apply to anything that drives a browser: tests, step definitions and page objects.
  if (selenium || file.methods.some(m => !isJavaMethodDisabled(m) && m.annotations.some(a => TEST_ANNOTATIONS.has(a) || STEP_ANNOTATIONS.has(a)))) {
    const activeMasked = blankDisabledRanges(file.masked, file.disabledRanges)
    const lineAtMasked = lineIndex(activeMasked)
    for (const s of activeMasked.matchAll(/\bThread\s*\.\s*sleep\s*\(/g)) {
      issues.push({
        rule: 'selenium-thread-sleep',
        severity: 'warning',
        message: 'Thread.sleep() is a fixed pause: slow when the page is ready, flaky when it is not',
        line: lineAtMasked(s.index ?? 0),
        category: 'ai-slop',
        suggestion: 'Use WebDriverWait with an ExpectedCondition (or Awaitility for non-UI polling)'
      })
    }
    for (const c of activeMasked.matchAll(/\bcatch\s{0,20}\([^)]{0,300}\)\s{0,200}\{\s{0,2000}\}/g)) {
      // A comment inside the block ("// Ignore", "// expected under load") is a deliberate decision, not a swallowed error.
      if (/\/\/|\/\*/.test(source.slice(c.index ?? 0, (c.index ?? 0) + c[0].length))) continue
      if (/\bcatch\s*\([^)]*\b(?:ignored?|expected|unused|_)\s*\)/i.test(c[0])) continue // the variable name says so
      issues.push({
        rule: 'selenium-empty-catch',
        severity: 'warning',
        message: 'Empty catch block swallows the failure: the test continues as if nothing went wrong',
        line: lineAtMasked(c.index ?? 0),
        category: 'ai-slop',
        suggestion: 'Let the exception fail the test, or catch the specific exception and assert on it'
      })
    }
    const tautologies: Array<{ offset: number; expr: string }> = []
    for (const t of activeMasked.matchAll(TAUTOLOGY_RE)) {
      const idx = t.index ?? 0
      tautologies.push({ offset: idx, expr: file.noComments.slice(idx, idx + t[0].length).replace(/\s+/g, '') })
    }
    for (const t of activeMasked.matchAll(LITERAL_EQUALS_RE)) {
      const idx = t.index ?? 0
      const span1 = t.indices?.[1]
      const span2 = t.indices?.[2]
      const span3 = t.indices?.[3]
      if (!span1 || !span2) continue
      const lit1 = file.noComments.slice(span1[0], span1[1])
      const lit2 = file.noComments.slice(span2[0], span2[1])
      const isTautology = span3
        ? lit1 === lit2 || lit2 === file.noComments.slice(span3[0], span3[1])
        : lit1 === lit2
      if (!isTautology) continue
      tautologies.push({ offset: idx, expr: file.noComments.slice(idx, idx + t[0].length).replace(/\s+/g, '') })
    }
    tautologies.sort((a, b) => a.offset - b.offset)
    for (const t of tautologies) {
      issues.push({
        rule: 'selenium-tautological-assertion',
        severity: 'critical',
        message: `Tautological assertion ${t.expr} can never fail`,
        line: lineAtMasked(t.offset),
        category: 'ai-slop',
        suggestion: 'Assert the actual value from the page against the expected one'
      })
    }
    if (/\bimplicitlyWait\s*\(/.test(activeMasked) && /\bWebDriverWait\b/.test(activeMasked)) {
      const idx = activeMasked.search(/\bimplicitlyWait\s*\(/)
      issues.push({
        rule: 'selenium-implicit-plus-explicit-wait',
        severity: 'warning',
        message: 'Implicit and explicit waits are mixed in this file: the timeouts add up unpredictably',
        line: lineAtMasked(idx),
        category: 'ai-slop',
        suggestion: 'Pick one: prefer explicit WebDriverWait and leave the implicit wait at zero'
      })
    }
  }
  return issues
}

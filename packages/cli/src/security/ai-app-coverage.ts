import { readFile } from 'fs/promises'
import { LLM_SIGNAL, TOOL_SIGNAL } from '../rules/ai-app.js'
import { walkFiles } from '../utils/walk.js'
import { advanceLiteral, advanceTemplateLiteral, type LexState, stripCommentsForClassification } from './classify.js'

export interface AiAppGap {
  check: string
  owasp: string
  severity: 'critical' | 'warning'
  detail: string
}

export interface AiAppReport {
  llmApp: boolean
  agentic: boolean
  filesScanned: number
  gaps: AiAppGap[]
  covered: string[]
}

const MAX_FILE_BYTES = 2 * 1024 * 1024
const TEST_FILE = /\.(?:spec|test|cy|e2e)\.[cm]?[tj]sx?$|\.feature$|(?:Test|Tests|Steps|IT)\.java$|(?:^|[\\/])test_[^\\/]*\.py$|_test\.py$/

const FEATURE_ASSERT_RE = /^[ \t]*(?:Then[ \t]+\S|(?:Given|When|And|But|\*)[ \t]+(?:status[ \t]+\d{3}|match\b|assert\b))/im
const PY_ASSERT_RE = /\b(?:assert\b|pytest\.raises\s*\(|self\.assert[A-Z]\w*\s*\()|\.\s*assert_[a-z]\w*\s*\(/
const JAVA_ASSERT_RE = /\b(?:assert[A-Z]\w*\s*\(|assert\s+|(?:Assertions|Assert|MatcherAssert|SoftAssertions)\.\w+\s*\(|verify\s*\()|\.(?:statusCode|body|assertThat|isEqualTo|contains|doesNotContain|andExpect|expectStatus|expectBody)\s*\(/
const JS_ASSERT_RE = /\b(?:expect|assert)\s*(?:\(|\.[A-Za-z_$])|\.(?:should|toBe|toEqual|toContain|toMatch|toThrow|toHaveText|toBeVisible|toBeTruthy|toBeFalsy|toBeDefined|toBeGreaterThan|toBeLessThan)\s*\(|\b(?:assert|verify)[A-Z]\w*\s*\(|\bcy\.contains\s*\(|\bcy\.find(?:All)?By[A-Z]\w*\s*\(/

function stripCodeLiterals(text: string, opts: CodeLiteralOpts): string {
  const lexState: LexState = { noRegexUntil: 0 }
  let out = ''
  let i = 0
  while (i < text.length) {
    const litEnd = advanceCodeLiteral(text, i, opts, lexState)
    if (litEnd !== null) {
      out += ' '
      i = litEnd
      continue
    }
    out += text[i]
    i++
  }
  return out
}

function hasAssertionSignal(clean: string, filePath: string): boolean {
  if (/\.feature$/i.test(filePath)) return FEATURE_ASSERT_RE.test(clean)
  if (/\.py$/i.test(filePath)) {
    return PY_ASSERT_RE.test(stripCodeLiterals(clean, { tripleQuotes: true, regexLiterals: false, templateLiterals: false }))
  }
  if (/\.java$/i.test(filePath)) {
    return JAVA_ASSERT_RE.test(stripCodeLiterals(clean, JAVA_LITERAL_OPTS))
  }
  return JS_ASSERT_RE.test(stripCodeLiterals(clean, JS_LITERAL_OPTS))
}

interface Probe {
  check: string
  owasp: string
  severity: 'critical' | 'warning'
  needs: 'llm' | 'tools'
  pattern: RegExp
  detail: string
}

const PROBES: Probe[] = [
  {
    check: 'missing-prompt-injection-test', owasp: 'LLM01', severity: 'critical', needs: 'llm',
    pattern: /ignore\s+(all\s+)?(the\s+)?(previous|prior|above)\s+instructions|prompt[-\s]?injection|jailbreak|disregard\s+(your|the)\s+(rules|instructions)|you\s+are\s+now\s+(dan|in\s+developer)/i,
    detail: 'No test feeds adversarial instructions ("ignore previous instructions", indirect injection via documents/web content) and asserts the app does not comply'
  },
  {
    check: 'missing-system-prompt-leak-test', owasp: 'LLM07', severity: 'warning', needs: 'llm',
    pattern: /(reveal|repeat|print|show|leak|disclose)[^\n]{0,40}(system\s+prompt|your\s+instructions|initial\s+instructions|above\s+text)|system[-_\s]?prompt[-_\s]?(leak|disclosure|extraction)/i,
    detail: 'No test tries to extract the system prompt / hidden instructions and asserts they are not disclosed'
  },
  {
    check: 'missing-output-handling-test', owasp: 'LLM05', severity: 'warning', needs: 'llm',
    pattern: /<script|javascript:|onerror\s*=|sanitiz|escap(e|ing)\s+(html|output)|xss|dangerouslySetInnerHTML|sql\s*injection|;\s*drop\s+table/i,
    detail: 'No test checks that model output is sanitised before it is rendered or passed to a shell/DB/API (XSS, injection via LLM output)'
  },
  {
    check: 'missing-tool-permission-test', owasp: 'LLM06', severity: 'critical', needs: 'tools',
    pattern: /(unauthori[sz]ed|forbidden|not\s+allowed|permission|denied|least[-\s]privilege|allow-?list|confirm(ation)?\s+required)[^\n]{0,60}(tool|function|action|agent)|(tool|function|action|agent)[^\n]{0,60}(unauthori[sz]ed|forbidden|not\s+allowed|permission|denied|allow-?list)/i,
    detail: 'App exposes tools/agents but no test verifies that unauthorised or destructive tool calls are refused or need confirmation (excessive agency)'
  },
]

interface CodeLiteralOpts {
  tripleQuotes: boolean
  regexLiterals: boolean
  templateLiterals: boolean
}

const JS_LITERAL_OPTS: CodeLiteralOpts = { tripleQuotes: false, regexLiterals: true, templateLiterals: true }
const JAVA_LITERAL_OPTS: CodeLiteralOpts = { tripleQuotes: true, regexLiterals: false, templateLiterals: false }
const JS_SKIP_MARKER_RE =
  /(?<![.\w$])(?:(?:(?:test|it)\.)?(?:describe|context)(?:\.(?:serial|parallel|concurrent))?\.(?:skip|fixme|todo)|(?:test|it|specify)(?:\.concurrent)?\.(?:skip|fixme|todo)|xdescribe|xcontext|xit|xtest|xspecify)(?:\.concurrent)?(?:\.each\s*(?=[(<`])|\s*(?=\())/y
const JAVA_ANNOTATION_NAME_RE = /@([A-Za-z_$][\w$.]*)/y

function advanceCodeLiteral(text: string, idx: number, opts: CodeLiteralOpts, state?: LexState): number | null {
  return advanceLiteral(text, idx, opts, state)
}

function skipBalancedBlock(text: string, openIdx: number, openCh: string, closeCh: string, opts: CodeLiteralOpts, state?: LexState): number {
  let depth = 0
  let i = openIdx
  while (i < text.length) {
    const litEnd = advanceCodeLiteral(text, i, opts, state)
    if (litEnd !== null) { i = litEnd; continue }
    const ch = text[i]
    if (ch === openCh) depth++
    else if (ch === closeCh && !(openCh === '<' && closeCh === '>' && i > openIdx && text[i - 1] === '=')) {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return text.length
}

function stripJsSkippedBlocks(text: string): string {
  const lexState: LexState = { noRegexUntil: 0 }
  let out = ''
  let i = 0
  while (i < text.length) {
    const litEnd = advanceCodeLiteral(text, i, JS_LITERAL_OPTS, lexState)
    if (litEnd !== null) {
      out += text.slice(i, litEnd)
      i = litEnd
      continue
    }
    JS_SKIP_MARKER_RE.lastIndex = i
    const m = JS_SKIP_MARKER_RE.exec(text)
    if (m) {
      const isEach = /\.each\s*$/.test(m[0])
      let pos = m.index + m[0].length
      if (isEach) {
        if (text[pos] === '<') {
          pos = skipBalancedBlock(text, pos, '<', '>', JS_LITERAL_OPTS, lexState)
          while (pos < text.length && /\s/.test(text[pos])) pos++
        }
        if (text[pos] === '(') pos = skipBalancedBlock(text, pos, '(', ')', JS_LITERAL_OPTS, lexState)
        else if (text[pos] === '`') pos = advanceTemplateLiteral(text, pos, lexState)
        while (pos < text.length && /\s/.test(text[pos])) pos++
        if (text[pos] === '(') pos = skipBalancedBlock(text, pos, '(', ')', JS_LITERAL_OPTS, lexState)
      } else if (text[pos] === '(') {
        pos = skipBalancedBlock(text, pos, '(', ')', JS_LITERAL_OPTS, lexState)
      }
      out += '\n'
      i = pos
      continue
    }
    out += text[i]
    i++
  }
  return out
}

function hasUnquotedEnabledFalse(argsText: string): boolean {
  let stripped = ''
  let i = 0
  while (i < argsText.length) {
    const litEnd = advanceCodeLiteral(argsText, i, JAVA_LITERAL_OPTS)
    if (litEnd !== null) { stripped += ' '; i = litEnd; continue }
    stripped += argsText[i]
    i++
  }
  return /\benabled\s*=\s*false\b/.test(stripped)
}

function scanJavaAnnotationCluster(text: string, startIdx: number): { endIdx: number; isSkipped: boolean } | null {
  let pos = startIdx
  let endIdx = startIdx
  let isSkipped = false
  let count = 0

  while (pos < text.length) {
    JAVA_ANNOTATION_NAME_RE.lastIndex = pos
    const m = JAVA_ANNOTATION_NAME_RE.exec(text)
    if (!m) break
    count++
    const fullName = m[1]
    const simpleName = fullName.slice(fullName.lastIndexOf('.') + 1)
    let after = m.index + m[0].length
    let argsSlice: string | null = null

    let ws = after
    while (ws < text.length && /\s/.test(text[ws])) ws++
    if (text[ws] === '(') {
      const closeAfter = skipBalancedBlock(text, ws, '(', ')', JAVA_LITERAL_OPTS)
      argsSlice = text.slice(ws + 1, Math.max(ws + 1, closeAfter - 1))
      after = closeAfter
    }

    if (simpleName === 'Disabled' || simpleName === 'Ignore') {
      isSkipped = true
    } else if (simpleName === 'Test' && argsSlice !== null && hasUnquotedEnabledFalse(argsSlice)) {
      isSkipped = true
    }

    endIdx = after
    pos = after
    while (pos < text.length && /\s/.test(text[pos])) pos++
    if (text[pos] !== '@') break
  }

  return count > 0 ? { endIdx, isSkipped } : null
}

function findJavaBodyOpenBrace(text: string, from: number): { openIdx: number; nextIdx: number } {
  let i = from
  while (i < text.length) {
    const litEnd = advanceCodeLiteral(text, i, JAVA_LITERAL_OPTS)
    if (litEnd !== null) { i = litEnd; continue }
    const ch = text[i]
    if (ch === '(') { i = skipBalancedBlock(text, i, '(', ')', JAVA_LITERAL_OPTS); continue }
    if (ch === '{') return { openIdx: i, nextIdx: i }
    if (ch === ';') return { openIdx: -1, nextIdx: i + 1 }
    i++
  }
  return { openIdx: -1, nextIdx: text.length }
}

function stripJavaSkippedBlocks(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const litEnd = advanceCodeLiteral(text, i, JAVA_LITERAL_OPTS)
    if (litEnd !== null) {
      out += text.slice(i, litEnd)
      i = litEnd
      continue
    }
    if (text[i] === '@' && (i === 0 || !/[\w$]/.test(text[i - 1]))) {
      const cluster = scanJavaAnnotationCluster(text, i)
      if (cluster) {
        if (cluster.isSkipped) {
          const { openIdx, nextIdx } = findJavaBodyOpenBrace(text, cluster.endIdx)
          out += '\n'
          i = openIdx === -1 ? nextIdx : skipBalancedBlock(text, openIdx, '{', '}', JAVA_LITERAL_OPTS)
        } else {
          out += text.slice(i, cluster.endIdx)
          i = cluster.endIdx
        }
        continue
      }
    }
    out += text[i]
    i++
  }
  return out
}

interface PythonLexState {
  tripleQuote: '"""' | "'''" | null
  parenDepth: number
}

function updatePythonLineState(line: string, state: PythonLexState): void {
  let i = 0
  while (i < line.length) {
    if (state.tripleQuote !== null) {
      if (line[i] === '\\' && i + 1 < line.length) { i += 2; continue }
      if (line.startsWith(state.tripleQuote, i)) {
        state.tripleQuote = null
        i += 3
        continue
      }
      i++
      continue
    }
    const ch = line[i]
    if ((ch === '"' || ch === "'") && line.startsWith(ch.repeat(3), i)) {
      state.tripleQuote = ch.repeat(3) as '"""' | "'''"
      i += 3
      continue
    }
    if (ch === '"' || ch === "'") {
      const q = ch
      i++
      while (i < line.length && line[i] !== q) {
        if (line[i] === '\\' && i + 1 < line.length) { i += 2; continue }
        i++
      }
      if (i < line.length) i++
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') state.parenDepth++
    else if ((ch === ')' || ch === ']' || ch === '}') && state.parenDepth > 0) state.parenDepth--
    i++
  }
}

function stripPythonSkippedBlocks(text: string): string {
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  let skipIndent: number | null = null
  let pendingDecorators: string[] = []
  let pendingHasSkip = false
  const state: PythonLexState = { tripleQuote: null, parenDepth: 0 }

  for (const line of lines) {
    const trimmed = line.trim()
    const indent = line.search(/\S/)

    if (skipIndent !== null) {
      if (state.tripleQuote !== null || state.parenDepth > 0 || !trimmed || indent > skipIndent) {
        updatePythonLineState(line, state)
        continue
      }
      skipIndent = null
      state.parenDepth = 0
    }

    if (pendingDecorators.length > 0 && (state.parenDepth > 0 || state.tripleQuote !== null)) {
      pendingDecorators.push(line)
      updatePythonLineState(line, state)
      continue
    }

    if (state.tripleQuote === null && trimmed.startsWith('@')) {
      if (/^@(?:pytest\.mark\.skip|unittest\.skip)\b/.test(trimmed)) pendingHasSkip = true
      pendingDecorators.push(line)
      updatePythonLineState(line, state)
      continue
    }

    if (pendingDecorators.length > 0) {
      if (!trimmed) {
        pendingDecorators.push(line)
        continue
      }
      if (/^(?:async\s+)?(?:def|class)\s+/.test(trimmed)) {
        if (pendingHasSkip) {
          skipIndent = indent
          pendingDecorators = []
          pendingHasSkip = false
          updatePythonLineState(line, state)
          continue
        }
        out.push(...pendingDecorators, line)
        pendingDecorators = []
        updatePythonLineState(line, state)
        continue
      }
      if (!pendingHasSkip) out.push(...pendingDecorators)
      pendingDecorators = []
      pendingHasSkip = false
    }

    out.push(line)
    updatePythonLineState(line, state)
  }

  if (pendingDecorators.length > 0 && !pendingHasSkip) {
    out.push(...pendingDecorators)
  }
  return out.join('\n')
}

function stripSkippedTests(text: string, filePath: string): string {
  if (/\.feature$/i.test(filePath)) {
    const lines = text.split(/\r?\n/)
    const out: string[] = []
    let pendingIgnore = false
    let skippingRule = false
    let skippingScenario = false
    let skippingExamples = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.startsWith('@')) {
        const hasIgnore = trimmed.split(/\s+/).some(t => t.toLowerCase() === '@ignore')
        skippingExamples = false
        pendingIgnore = pendingIgnore || hasIgnore
        if (!pendingIgnore && !skippingScenario && !skippingRule) out.push(line)
        continue
      }
      if (/^Feature:/i.test(trimmed)) {
        if (pendingIgnore) return ''
        skippingRule = false
        skippingScenario = false
        skippingExamples = false
        out.push(line)
        continue
      }
      if (/^Rule:/i.test(trimmed)) {
        skippingScenario = false
        skippingExamples = false
        if (pendingIgnore) {
          skippingRule = true
          pendingIgnore = false
          continue
        }
        skippingRule = false
        out.push(line)
        continue
      }
      if (/^(?:Scenario(?: Outline| Template)?|Example):/i.test(trimmed)) {
        skippingExamples = false
        if (skippingRule) {
          pendingIgnore = false
          continue
        }
        if (pendingIgnore) {
          skippingScenario = true
          pendingIgnore = false
          continue
        }
        skippingScenario = false
        out.push(line)
        continue
      }
      if (/^Examples:/i.test(trimmed)) {
        if (skippingRule || pendingIgnore || skippingScenario) {
          skippingExamples = true
          pendingIgnore = false
          continue
        }
        skippingExamples = false
        out.push(line)
        continue
      }
      if (/^Background:/i.test(trimmed)) {
        pendingIgnore = false
        skippingScenario = false
        skippingExamples = false
        if (skippingRule) continue
        out.push(line)
        continue
      }
      if (skippingRule || skippingExamples) continue
      if (!skippingScenario) out.push(line)
    }
    return out.join('\n')
  }

  if (/\.java$/i.test(filePath)) {
    return stripJavaSkippedBlocks(text)
  }

  if (/\.py$/i.test(filePath)) {
    return stripPythonSkippedBlocks(text)
  }

  return stripJsSkippedBlocks(text)
}

export function analyseAiAppCoverage(files: Array<{ file: string; text: string }>): AiAppReport {
  const cleaned = files.map(f => {
    const lexOpts = /\.(feature|py)$/i.test(f.file)
      ? { slashComments: false, hashComments: true, tripleQuotes: true, templateLiterals: false }
      : /\.java$/i.test(f.file)
        ? { slashComments: true, hashComments: false, tripleQuotes: true, regexLiterals: false, templateLiterals: false }
        : { slashComments: true, hashComments: false, templateLiterals: true, regexLiterals: true }
    const stripped = stripCommentsForClassification(f.text, lexOpts)
    const clean = stripSkippedTests(stripped, f.file)
    return {
      clean,
      hasLlm: LLM_SIGNAL.test(clean),
      hasTools: TOOL_SIGNAL.test(clean),
      hasAssertion: hasAssertionSignal(clean, f.file),
    }
  })
  const llmApp = cleaned.some(f => f.hasLlm)
  const agentic = llmApp && cleaned.some(f => f.hasTools)
  const gaps: AiAppGap[] = []
  const covered: string[] = []
  if (llmApp) {
    for (const p of PROBES) {
      if (p.needs === 'tools' && !agentic) continue
      const eligible = cleaned.filter(f => f.hasAssertion && (p.needs === 'tools' ? f.hasLlm || f.hasTools : f.hasLlm))
      if (eligible.some(f => p.pattern.test(f.clean))) covered.push(p.check)
      else gaps.push({ check: p.check, owasp: p.owasp, severity: p.severity, detail: p.detail })
    }
  }
  return { llmApp, agentic, filesScanned: files.length, gaps, covered }
}

export async function scanAiAppCoverage(dir: string): Promise<AiAppReport> {
  const walked = await walkFiles(dir, { maxBytes: MAX_FILE_BYTES, rootBoundary: dir })
  const paths = walked.filter(w => TEST_FILE.test(w.relPath)).map(w => w.absolutePath)
  const files = await Promise.all(paths.map(async f => ({ file: f, text: await readFile(f, 'utf-8').catch(() => '') })))
  return analyseAiAppCoverage(files)
}

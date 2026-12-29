import { readFile } from 'fs/promises'
import { LLM_SIGNAL, TOOL_SIGNAL } from '../rules/ai-app.js'
import { walkFiles } from '../utils/walk.js'
import { advanceLiteral, stripCommentsForClassification } from './classify.js'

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
const TEST_FILE = /\.(spec|test|cy)\.[tj]sx?$|\.feature$|(Test|Tests|Steps)\.java$|test_.*\.py$|.*_test\.py$/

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

function findNextToken(text: string, from: number, target: string, regexLiterals: boolean): number {
  let i = from
  while (i < text.length) {
    const litEnd = advanceLiteral(text, i, { tripleQuotes: false, regexLiterals })
    if (litEnd !== null) { i = litEnd; continue }
    if (text[i] === target) return i
    i++
  }
  return -1
}

function skipBalancedBlock(text: string, openIdx: number, openCh: string, closeCh: string, regexLiterals: boolean): number {
  let depth = 0
  let i = openIdx
  while (i < text.length) {
    const litEnd = advanceLiteral(text, i, { tripleQuotes: false, regexLiterals })
    if (litEnd !== null) { i = litEnd; continue }
    const ch = text[i]
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return text.length
}

function stripMarkedBlocks(text: string, markerRe: RegExp, openCh: string, closeCh: string, regexLiterals: boolean): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const litEnd = advanceLiteral(text, i, { tripleQuotes: false, regexLiterals })
    if (litEnd !== null) {
      out += text.slice(i, litEnd)
      i = litEnd
      continue
    }
    markerRe.lastIndex = i
    const m = markerRe.exec(text)
    if (m) {
      const openIdx = findNextToken(text, m.index + m[0].length - (m[0].endsWith(openCh) ? 1 : 0), openCh, regexLiterals)
      if (openIdx === -1) break
      out += '\n'
      i = skipBalancedBlock(text, openIdx, openCh, closeCh, regexLiterals)
      continue
    }
    out += text[i]
    i++
  }
  return out
}

function findJavaBodyOpenBrace(text: string, from: number): { openIdx: number; nextIdx: number } {
  let i = from
  while (i < text.length) {
    const litEnd = advanceLiteral(text, i, { tripleQuotes: false, regexLiterals: false })
    if (litEnd !== null) { i = litEnd; continue }
    const ch = text[i]
    if (ch === '(') { i = skipBalancedBlock(text, i, '(', ')', false); continue }
    if (ch === '{') return { openIdx: i, nextIdx: i }
    if (ch === ';') return { openIdx: -1, nextIdx: i + 1 }
    i++
  }
  return { openIdx: -1, nextIdx: text.length }
}

function stripJavaSkippedBlocks(text: string): string {
  const markerRe = /@(?:Disabled|Ignore)\b/y
  let out = ''
  let i = 0
  while (i < text.length) {
    const litEnd = advanceLiteral(text, i, { tripleQuotes: false, regexLiterals: false })
    if (litEnd !== null) {
      out += text.slice(i, litEnd)
      i = litEnd
      continue
    }
    markerRe.lastIndex = i
    const m = markerRe.exec(text)
    if (m) {
      const { openIdx, nextIdx } = findJavaBodyOpenBrace(text, m.index + m[0].length)
      out += '\n'
      i = openIdx === -1 ? nextIdx : skipBalancedBlock(text, openIdx, '{', '}', false)
      continue
    }
    out += text[i]
    i++
  }
  return out
}

function stripSkippedTests(text: string, filePath: string): string {
  if (/\.feature$/i.test(filePath)) {
    const lines = text.split(/\r?\n/)
    const out: string[] = []
    let pendingIgnore = false
    let skippingScenario = false
    let skippingExamples = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.startsWith('@')) {
        const hasIgnore = trimmed.split(/\s+/).some(t => t.toLowerCase() === '@ignore')
        skippingExamples = false
        pendingIgnore = pendingIgnore || hasIgnore
        if (!pendingIgnore && !skippingScenario) out.push(line)
        continue
      }
      if (/^Feature:/i.test(trimmed)) {
        if (pendingIgnore) return ''
        skippingScenario = false
        skippingExamples = false
        out.push(line)
        continue
      }
      if (/^Scenario(?: Outline)?:/i.test(trimmed)) {
        skippingExamples = false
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
        if (pendingIgnore || skippingScenario) {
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
        out.push(line)
        continue
      }
      if (skippingExamples) {
        if (trimmed === '' || trimmed.startsWith('|')) continue
        skippingExamples = false
      }
      if (!skippingScenario) out.push(line)
    }
    return out.join('\n')
  }

  if (/\.java$/i.test(filePath)) {
    return stripJavaSkippedBlocks(text)
  }

  if (/\.py$/i.test(filePath)) {
    const lines = text.split(/\r?\n/)
    const out: string[] = []
    let skipIndent: number | null = null
    let sawSkipDecorator = false
    for (const line of lines) {
      const trimmed = line.trim()
      const indent = line.search(/\S/)
      if (skipIndent !== null) {
        if (!trimmed || indent > skipIndent) continue
        skipIndent = null
      }
      if (/^@(?:pytest\.mark\.skip|unittest\.skip)\b/.test(trimmed)) { sawSkipDecorator = true; continue }
      if (sawSkipDecorator && /^(?:async\s+)?(?:def|class)\s+/.test(trimmed)) {
        skipIndent = indent
        sawSkipDecorator = false
        continue
      }
      out.push(line)
    }
    return out.join('\n')
  }

  return stripMarkedBlocks(
    text,
    /(?<![.\w$])(?:(?:(?:test|it)\.)?describe\.(?:skip|fixme)|(?:test|it)\.(?:skip|fixme|todo)|xit|xtest|xdescribe)\s*\(/y,
    '(',
    ')',
    true
  )
}

export function analyseAiAppCoverage(files: Array<{ file: string; text: string }>): AiAppReport {
  const cleaned = files.map(f => {
    const isHashLang = /\.(feature|py)$/i.test(f.file)
    const stripped = stripCommentsForClassification(
      f.text,
      isHashLang ? { slashComments: false, hashComments: true } : { slashComments: true, hashComments: false }
    )
    const clean = stripSkippedTests(stripped, f.file)
    return {
      clean,
      hasLlm: LLM_SIGNAL.test(clean),
      hasTools: TOOL_SIGNAL.test(clean),
    }
  })
  const llmApp = cleaned.some(f => f.hasLlm)
  const agentic = llmApp && cleaned.some(f => f.hasTools)
  const gaps: AiAppGap[] = []
  const covered: string[] = []
  if (llmApp) {
    for (const p of PROBES) {
      if (p.needs === 'tools' && !agentic) continue
      const eligible = cleaned.filter(f => (p.needs === 'tools' ? f.hasLlm || f.hasTools : f.hasLlm))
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

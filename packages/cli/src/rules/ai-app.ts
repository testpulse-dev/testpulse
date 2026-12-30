import type { Issue } from '../types.js'
import { isCommentLine, stripBlockCommentsFromLine } from './security-hygiene.js'

/** Strong signals that the code under test is (or talks to) an LLM. Deliberately avoids bare "prompt" and bare "completion". */
export const LLM_SIGNAL = /\b(openai|anthropic|claude|gpt-?\d|gemini|llama|mistral|langchain|llamaindex|llm|chatbot|copilot|chat\/completions|createCompletion|textCompletion|completion\.choices|completions\.create|embeddings?)\b|system[_ ]prompt/i
export const TOOL_SIGNAL = /\b(tool_use|tool_calls?|function_call|tools\/call|mcp|agent(ic)?|function[-_ ]calling)\b/i

const LLM_SDK_IMPORT = /\b(?:from[ \t]+['"][^'"\n]{0,80}(?:openai|anthropic|langchain|llamaindex|cohere|mistral|google\/generative-ai)[^'"\n]{0,40}['"]|require\([ \t]*['"][^'"\n]{0,80}(?:openai|anthropic|langchain|llamaindex)[^'"\n]{0,40}['"][ \t]*\)|import[ \t]+(?:com\.openai|com\.anthropic|dev\.langchain4j|org\.springframework\.ai)\b)/i
const LLM_APP_RUNTIME_SIGNAL = /\b(?:llm|chatbot|copilot|openaiClient|anthropicClient|llmClient|chat\/completions|api\/chat|createCompletion|textCompletion|generateText|streamText|completion\.choices|completions\.create|messages\.create)\b|system[_ ]prompt/i
const LLM_CODE_IDENTIFIER = /\b(?:openai|anthropic|claude|gpt-?\d|gemini|llama|mistral|langchain|llamaindex)\b/i

const MAX_LINE_LENGTH = 4000
const FLOOR_PROXIMITY_LINES = 25
const LLM_OUTPUT_SUBJECT = /(?:content|text|answer|completion|output|reply|\bresponse\.?body[ \t]*$|\bchoices\b[^)\n]{0,40}\bmessage\b|\b(?:assistant|ai|bot|chat|llm|model|completion)[._-]?(?:message|result|response)\b)/i
const KARATE_SUBJECT = /(?:content|text|answer|completion|output|reply|\bchoices\b[^)\n]{0,40}\bmessage\b|\b(?:assistant|ai|bot|chat|llm|model|completion)[._-]?message\b)/i
const SCORE_SUBJECT = /(score|accuracy|similarity|f1|rouge|bleu)/i
const EXACT_LLM_STRING = /expect\(([^)]{1,200})\)\s{0,20}\.(toBe|toEqual|toStrictEqual)\(\s{0,20}(['"`])((?:(?!\3).){20,})\3/g
const CHAI_EXACT_STRING = /expect\(([^)]{1,200})\)\s{0,20}\.to\.(?:be\.)?(?:eq|equal|eql)\(\s{0,20}(['"`])((?:(?!\2).){20,})\2/g
const KARATE_EXACT = /\bmatch\s{1,20}(\S{1,200})\s{0,20}==\s{0,20}(['"])((?:(?!\2).){20,})\2/gi
const JAVA_EXACT = /\bassertEquals\(\s{0,20}"([^"\n]{20,})"\s{0,20},\s{0,20}([^)\n]{1,200})\)|\bassertThat\(\s{0,20}([^)\n]{1,200})\)\s{0,20}\.isEqualTo\(\s{0,20}"([^"\n]{20,})"\s{0,20}\)/g
const WEAK_SCORE = /expect\(([^)]{1,200})\)\s{0,20}\.(toBeGreaterThan\(\s{0,10}0\s{0,10}\)|toBeDefined\(\s{0,10}\)|toBeTruthy\(\s{0,10}\)|toBeLessThanOrEqual\(\s{0,10}1\s{0,10}\))/gi
const CHAI_WEAK_SCORE = /expect\(([^)]{1,200})\)\s{0,20}\.to\.(be\.(?:greaterThan|above)\(\s{0,10}0\s{0,10}\)|exist\b|be\.ok\b|be\.at\.most\(\s{0,10}1\s{0,10}\))/gi
const KARATE_WEAK_SCORE = /\b(?:assert\s{1,20}(\S{1,200})\s{0,10}>\s{0,10}0\b|match\s{1,20}(\S{1,200})\s{0,10}==\s{0,10}['"]#number['"])/gi
const JAVA_WEAK_SCORE = /\b(?:assertTrue\(\s{0,10}([^)\n]{1,200})\s{0,10}>\s{0,10}0\s{0,10}\)|assertNotNull\(\s{0,10}([^)\n]{1,200})\)|assertThat\(\s{0,10}([^)\n]{1,200})\)\s{0,20}\.(isGreaterThan\(\s{0,10}0\s{0,10}\)|isNotNull\(\s{0,10}\)|isLessThanOrEqualTo\(\s{0,10}1\s{0,10}\)))/g
const NUMERIC_FLOOR = /(?:expect\(([^)]{1,200})\)\s{0,20}\.(toBeGreaterThanOrEqual|toBeGreaterThan|to\.be\.(?:at\.least|least|greaterThan|above))\(\s{0,10}(\d+(?:\.\d+)?|\.\d+)\s{0,10}\)|assertThat\(\s{0,10}([^)\n]{1,200})\)\s{0,20}\.(isGreaterThanOrEqualTo|isGreaterThan)\(\s{0,10}(\d+(?:\.\d+)?|\.\d+)\s{0,10}\)|(?:assertTrue\(\s{0,10}|\bassert\s{1,20})([A-Za-z_][\w.$]{0,120})\s{0,10}(>=?)\s{0,10}(\d+(?:\.\d+)?|\.\d+))/gi
const INCLUSIVE_FLOOR_OP = /^(?:toBeGreaterThanOrEqual|to\.be\.(?:at\.)?least|isGreaterThanOrEqualTo|>=)$/i

function normalizeScoreSubject(raw: string): string {
  return raw.trim().replace(/\s*\.\s*/g, '.').replace(/\s+/g, ' ')
}

function stripQuotedStrings(line: string): string {
  let out = ''
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i++
      while (i < line.length) {
        if (line[i] === '\\' && i + 1 < line.length) { i += 2; continue }
        if (line[i] === ch) { i++; break }
        i++
      }
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

function hasLlmRuntimeSignal(lines: string[]): boolean {
  for (const line of lines) {
    if (line.length === 0) continue
    if (LLM_SDK_IMPORT.test(line) || LLM_APP_RUNTIME_SIGNAL.test(line)) return true
    if (LLM_CODE_IDENTIFIER.test(stripQuotedStrings(line))) return true
  }
  return false
}

function stripCommentLines(source: string): string[] {
  const rawLines = source.split(/\r?\n/)
  const codeLines: string[] = new Array(rawLines.length)
  let inBlockComment = false
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]
    if (raw.length > MAX_LINE_LENGTH) {
      codeLines[i] = ''
      continue
    }
    const rawTrimmed = raw.trim()
    if (!inBlockComment && (rawTrimmed.startsWith('//') || rawTrimmed.startsWith('#') || (rawTrimmed.startsWith('*') && isCommentLine(rawTrimmed)))) {
      codeLines[i] = ''
      continue
    }
    const stripped = stripBlockCommentsFromLine(raw, inBlockComment)
    inBlockComment = stripped.inBlockComment
    const codeTrimmed = stripped.code.trim()
    codeLines[i] = codeTrimmed.length === 0 || isCommentLine(codeTrimmed) ? '' : stripped.code
  }
  return codeLines
}

function collectNumericFloors(lines: string[]): Map<string, number[]> {
  const floors = new Map<string, number[]>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.length === 0) continue
    for (const m of line.matchAll(NUMERIC_FLOOR)) {
      const subject = m[1] ?? m[4] ?? m[7] ?? ''
      const op = m[2] ?? m[5] ?? m[8] ?? ''
      const rawNum = m[3] ?? m[6] ?? m[9] ?? ''
      if (!SCORE_SUBJECT.test(subject)) continue
      const num = Number(rawNum)
      const valid = INCLUSIVE_FLOOR_OP.test(op) ? num > 0 : num >= 0.01
      if (!valid) continue
      const key = normalizeScoreSubject(subject)
      const bucket = floors.get(key)
      if (bucket) bucket.push(i)
      else floors.set(key, [i])
    }
  }
  return floors
}

function hasLocalFloor(floors: Map<string, number[]>, subject: string, lineIndex: number): boolean {
  const bucket = floors.get(normalizeScoreSubject(subject))
  if (!bucket) return false
  return bucket.some(floorLine => Math.abs(floorLine - lineIndex) <= FLOOR_PROXIMITY_LINES)
}

export function scanAiApp(source: string): Issue[] {
  const lines = stripCommentLines(source)
  if (!lines.some(line => line.length > 0 && LLM_SIGNAL.test(line))) return []
  const checkExactMatch = hasLlmRuntimeSignal(lines)
  const issues: Issue[] = []
  const floors = collectNumericFloors(lines)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.length === 0) continue

    if (checkExactMatch) {
      let exactMatched = false
      for (const m of line.matchAll(EXACT_LLM_STRING)) {
        if (LLM_OUTPUT_SUBJECT.test(m[1])) { exactMatched = true; break }
      }
      if (!exactMatched) {
        for (const m of line.matchAll(CHAI_EXACT_STRING)) {
          if (LLM_OUTPUT_SUBJECT.test(m[1])) { exactMatched = true; break }
        }
      }
      if (!exactMatched) {
        for (const m of line.matchAll(KARATE_EXACT)) {
          if (KARATE_SUBJECT.test(m[1])) { exactMatched = true; break }
        }
      }
      if (!exactMatched) {
        for (const m of line.matchAll(JAVA_EXACT)) {
          const subject = m[2] ?? m[3] ?? ''
          if (LLM_OUTPUT_SUBJECT.test(subject)) { exactMatched = true; break }
        }
      }
      if (exactMatched) {
        issues.push({
          rule: 'nondeterministic-exact-match',
          severity: 'warning',
          message: 'Exact string match on LLM output — flaky by nature, breaks on any rephrasing',
          line: i + 1,
          category: 'ai-app',
          suggestion: 'Assert structure/properties (JSON schema, required facts, regex, semantic similarity) or pin temperature=0 and mock the model'
        })
      }
    }

    let weakMatched = false
    for (const m of line.matchAll(WEAK_SCORE)) {
      if (!SCORE_SUBJECT.test(m[1])) continue
      if (/^toBeLessThanOrEqual/i.test(m[2]) && hasLocalFloor(floors, m[1], i)) continue
      weakMatched = true
      break
    }
    if (!weakMatched) {
      for (const m of line.matchAll(CHAI_WEAK_SCORE)) {
        if (!SCORE_SUBJECT.test(m[1])) continue
        if (/^be\.at\.most/i.test(m[2]) && hasLocalFloor(floors, m[1], i)) continue
        weakMatched = true
        break
      }
    }
    if (!weakMatched) {
      for (const m of line.matchAll(KARATE_WEAK_SCORE)) {
        const subject = m[1] ?? m[2] ?? ''
        if (SCORE_SUBJECT.test(subject)) { weakMatched = true; break }
      }
    }
    if (!weakMatched) {
      for (const m of line.matchAll(JAVA_WEAK_SCORE)) {
        const subject = m[1] ?? m[2] ?? m[3] ?? ''
        if (!SCORE_SUBJECT.test(subject)) continue
        if (m[4] && /^isLessThanOrEqualTo/i.test(m[4]) && hasLocalFloor(floors, subject, i)) continue
        weakMatched = true
        break
      }
    }
    if (weakMatched) {
      issues.push({
        rule: 'eval-without-baseline',
        severity: 'warning',
        message: 'Eval score is only checked for existence / > 0 — no baseline, so quality regressions pass',
        line: i + 1,
        category: 'ai-app',
        suggestion: 'Compare against a recorded baseline or a minimum threshold (e.g. expect(score).toBeGreaterThanOrEqual(baseline - tolerance))'
      })
    }
  }
  return issues
}

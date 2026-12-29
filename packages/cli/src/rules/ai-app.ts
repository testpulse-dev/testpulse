import type { Issue } from '../types.js'

/** Strong signals that the code under test is (or talks to) an LLM. Deliberately avoids bare "prompt" (Playwright dialogs). */
export const LLM_SIGNAL = /\b(openai|anthropic|claude|gpt-?\d|gemini|llama|mistral|langchain|llamaindex|llm|chatbot|copilot|completions?|embeddings?)\b|system[_ ]prompt/i
export const TOOL_SIGNAL = /\b(tool_use|tool_calls?|function_call|tools\/call|mcp|agent(ic)?|function[-_ ]calling)\b/i

const MAX_LINE_LENGTH = 4000
const LLM_OUTPUT_SUBJECT = /(content|text|answer|completion|message|output|reply|response\.?body|result)/i
const KARATE_SUBJECT = /(content|text|answer|completion|message|output|reply)/i
const SCORE_SUBJECT = /(score|accuracy|similarity|f1|rouge|bleu)/i
const EXACT_LLM_STRING = /expect\(([^)]{1,200})\)\s{0,20}\.(toBe|toEqual|toStrictEqual)\(\s{0,20}(['"`])((?:(?!\3).){20,})\3/g
const KARATE_EXACT = /\bmatch\s{1,20}(\S{1,200})\s{0,20}==\s{0,20}(['"])((?:(?!\2).){20,})\2/gi
const WEAK_SCORE = /expect\(([^)]{1,200})\)\s{0,20}\.(toBeGreaterThan\(\s{0,10}0\s{0,10}\)|toBeDefined\(\s{0,10}\)|toBeTruthy\(\s{0,10}\)|toBeLessThanOrEqual\(\s{0,10}1\s{0,10}\))/gi

export function scanAiApp(source: string): Issue[] {
  if (!LLM_SIGNAL.test(source)) return []
  const issues: Issue[] = []
  const lines = source.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.length > MAX_LINE_LENGTH) continue
    let exactMatched = false
    for (const m of line.matchAll(EXACT_LLM_STRING)) {
      if (LLM_OUTPUT_SUBJECT.test(m[1])) { exactMatched = true; break }
    }
    if (!exactMatched) {
      for (const m of line.matchAll(KARATE_EXACT)) {
        if (KARATE_SUBJECT.test(m[1])) { exactMatched = true; break }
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
    let weakMatched = false
    for (const m of line.matchAll(WEAK_SCORE)) {
      if (SCORE_SUBJECT.test(m[1])) { weakMatched = true; break }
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

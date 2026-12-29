import type { Issue } from '../types.js'
import { HELPER_SLEEP_SOURCE } from '../helper-names.js'
import { lineIndex, parseJava, type JavaFile } from './java-model.js'

const STEP_ANNOTATIONS = new Set(['Given', 'When', 'Then', 'And', 'But'])
const STEP_LABEL = /@(?:[\w.]+\.)?(?:Given|When|Then|And|But)\s*\(\s*(?:value\s*=\s*)?["']([^"'\n]{1,1000})["']/
const SLEEP_RE = new RegExp(
  `(${HELPER_SLEEP_SOURCE}|\\b(?:Thread\\.sleep|TimeUnit\\.\\w+\\.sleep)\\s*\\()\\s*([^)\\n]{0,100})\\)`,
  'gi'
)
const PRINT_RE = /\bSystem\.(out|err)\.(print|println)\s*\(/g

export function looksLikeCucumberJavaStepFile(filePath: string, source: string): boolean {
  if (!filePath.endsWith('.java')) return false
  return /io\.cucumber\.java|cucumber\.api\.java/.test(source) || /@(Given|When|Then)\s*\(/.test(source)
}

export function parseCucumberJava(source: string, _filePath: string, parsed?: JavaFile): Issue[] {
  const file = parsed ?? parseJava(source)
  const issues: Issue[] = []

  for (const m of file.methods) {
    if (!m.annotations.some(a => STEP_ANNOTATIONS.has(a))) continue
    const labelMatch = STEP_LABEL.exec(m.rawAnnotationText)
    const stepText = labelMatch ? labelMatch[1] : m.name

    if (m.body.trim() === '') {
      issues.push({
        rule: 'cucumber-java-empty-step-body',
        severity: 'critical',
        message: `Step "${stepText}" has an empty method body — it silently passes`,
        line: m.line
      })
      continue
    }

    const lineAt = lineIndex(m.body)
    for (const sleepMatch of m.body.matchAll(SLEEP_RE)) {
      const callName = sleepMatch[1].replace(/\s*\($/, '')
      const rawArg = sleepMatch[2].trim()
      const arg = rawArg.includes('(') ? '...' : rawArg
      issues.push({
        rule: 'cucumber-java-explicit-sleep',
        severity: 'warning',
        message: `Step "${stepText}" uses ${callName}(${arg}) — use explicit waits / retry instead`,
        line: m.bodyLine + lineAt(sleepMatch.index ?? 0) - 1
      })
    }

    for (const printMatch of m.body.matchAll(PRINT_RE)) {
      issues.push({
        rule: 'cucumber-java-print-in-step',
        severity: 'info',
        message: `Step "${stepText}" contains System.${printMatch[1]}.${printMatch[2]}(...) — remove debug prints before merging`,
        line: m.bodyLine + lineAt(printMatch.index ?? 0) - 1
      })
    }
  }

  return issues
}

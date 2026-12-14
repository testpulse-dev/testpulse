import type { Issue } from '../types.js'
import { parseJava, type JavaFile } from './java-model.js'

const STEP_ANNOTATIONS = new Set(['Given', 'When', 'Then', 'And', 'But'])
const STEP_LABEL = /@(?:[\w.]+\.)?(?:Given|When|Then|And|But)\s*\(\s*(?:value\s*=\s*)?["']([^"'\n]{1,1000})["']/
const SLEEP_RE = /\b(Thread\.sleep|TimeUnit\.\w+\.sleep|(?:helpers?|helperFunctions?|utils?|utilities|tools?|fixtures?|support|common|lib)\.(?:sleep|pause|delay))\s*\(\s*(\d+)\s*\)/i
const PRINT_RE = /\bSystem\.(out|err)\.(print|println)\s*\(/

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

    const sleepMatch = SLEEP_RE.exec(m.body)
    if (sleepMatch) {
      issues.push({
        rule: 'cucumber-java-explicit-sleep',
        severity: 'warning',
        message: `Step "${stepText}" uses ${sleepMatch[1]}(${sleepMatch[2]}) — use explicit waits / retry instead`,
        line: m.bodyLine + m.body.slice(0, sleepMatch.index).split('\n').length - 1
      })
    }

    const printMatch = PRINT_RE.exec(m.body)
    if (printMatch) {
      issues.push({
        rule: 'cucumber-java-print-in-step',
        severity: 'info',
        message: `Step "${stepText}" contains System.${printMatch[1]}.${printMatch[2]}(...) — remove debug prints before merging`,
        line: m.bodyLine + m.body.slice(0, printMatch.index).split('\n').length - 1
      })
    }
  }

  return issues
}

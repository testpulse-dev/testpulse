import { readFileSync } from 'fs'
import path from 'path'
import type { ScoreResult } from '../scoring.js'
import type { AnalysisResult, IssueSeverity } from '../types.js'
import { RULE_REGISTRY } from '../rule-registry.js'

const DEFAULT_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const LEVEL: Record<IssueSeverity, 'error' | 'warning' | 'note'> = {
  critical: 'error',
  warning: 'warning',
  info: 'note'
}

function toSarifUri(rootDir: string, file: string): string {
  return path.relative(rootDir, file)
    .replace(/\\/g, '/')
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/')
}

export function toSarif(results: AnalysisResult[], rootDir: string, version = DEFAULT_VERSION) {
  const usedRules = new Set<string>()
  const sarifResults = results.flatMap(r =>
    r.issues.map(issue => {
      usedRules.add(issue.rule)
      const uri = toSarifUri(rootDir, r.file)
      return {
        ruleId: issue.rule,
        level: LEVEL[issue.severity],
        message: { text: issue.suggestion ? `${issue.message} — ${issue.suggestion}` : issue.message },
        locations: [{
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine: Math.max(1, issue.line) }
          }
        }],
        partialFingerprints: issue.fingerprint ? { testpulseFingerprint: issue.fingerprint } : undefined
      }
    })
  )

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'Testpulse',
          version,
          informationUri: 'https://github.com/barurb1996/testpulse',
          rules: [...usedRules].map(id => {
            const meta = RULE_REGISTRY[id]
            return {
              id,
              shortDescription: { text: meta?.description ?? id },
              defaultConfiguration: { level: meta ? LEVEL[meta.severity] : 'warning' },
              properties: meta ? { category: meta.category, tags: [meta.category] } : undefined
            }
          })
        }
      },
      results: sarifResults
    }]
  }
}

export function toJson(results: AnalysisResult[], rootDir: string, score: number, details?: ScoreResult) {
  return {
    score,
    ...(details ? { grade: details.grade, scoreVersion: details.version, tests: details.tests, cleanFilesPercent: details.cleanFilesPercent, findingsPer100Tests: details.findingsPer100Tests } : {}),
    files: results.map(r => ({
      file: path.relative(rootDir, r.file).replace(/\\/g, '/'),
      issues: r.issues,
      ...(r.tests !== undefined ? { tests: r.tests } : {}),
      ...(r.parseError ? { parseError: r.parseError } : {})
    }))
  }
}

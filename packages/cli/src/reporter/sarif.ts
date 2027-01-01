import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import path from 'path'
import type { ScoreResult } from '../scoring.js'
import type { AnalysisResult, IssueSeverity } from '../types.js'
import type { SecurityCoverageReport, SecurityGap } from '../security/coverage.js'
import { RULE_REGISTRY } from '../rule-registry.js'
import { redactSecrets } from '../utils/redact.js'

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

const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/
const WIN_UNC_RE = /^\\\\[^\\/]+[\\/][^\\/]+/

function encodeUriPath(p: string): string {
  return p
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/')
}

export function toSarifUri(rootDir: string, file: string): string {
  const isWin =
    WIN_DRIVE_RE.test(rootDir) ||
    WIN_DRIVE_RE.test(file) ||
    WIN_UNC_RE.test(rootDir) ||
    WIN_UNC_RE.test(file)
  const rel = (isWin ? path.win32.relative(rootDir, file) : path.relative(rootDir, file)).replace(/\\/g, '/')

  if (WIN_DRIVE_RE.test(rel)) {
    const drive = rel.slice(0, 2)
    const rest = rel.slice(3)
    return `file:///${drive}/${encodeUriPath(rest)}`
  }
  if (rel.startsWith('//')) {
    return `file:${encodeUriPath(rel)}`
  }

  const normalized = rel || (isWin ? path.win32.basename(file) : path.basename(file)) || file
  return encodeUriPath(normalized)
}

export function toSarif(results: AnalysisResult[], rootDir: string, version = DEFAULT_VERSION) {
  const usedRules = new Set<string>()
  const sarifResults = results.flatMap(r =>
    r.issues.map(issue => {
      usedRules.add(issue.rule)
      const uri = toSarifUri(rootDir, r.file)
      const msg = redactSecrets(issue.message)
      const sug = issue.suggestion ? redactSecrets(issue.suggestion) : undefined
      return {
        ruleId: issue.rule,
        level: LEVEL[issue.severity],
        message: { text: sug ? `${msg} — ${sug}` : msg },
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
          informationUri: 'https://github.com/testpulse-dev/testpulse',
          rules: [...usedRules].sort().map(id => {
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

const SECURITY_GAP_RULES: Record<SecurityGap['check'], { description: string; defaultLevel: 'error' | 'warning' | 'note' }> = {
  'missing-unauthenticated-test': {
    description: 'Secured OpenAPI endpoint has no test verifying 401 Unauthorized when called without valid credentials',
    defaultLevel: 'error'
  },
  'missing-forbidden-test': {
    description: 'OpenAPI endpoint documents 403 Forbidden but no test verifies access denial for an under-privileged caller',
    defaultLevel: 'warning'
  },
  'missing-object-level-authz-test': {
    description: 'Secured endpoint with an object identifier has no BOLA/IDOR test accessing another user\'s resource',
    defaultLevel: 'error'
  },
  'missing-input-validation-test': {
    description: 'Endpoint declares input validation constraints but no test sends invalid input and asserts 400/422',
    defaultLevel: 'warning'
  },
  'undocumented-endpoint-tested': {
    description: 'Endpoint exercised in tests is absent from the OpenAPI specification',
    defaultLevel: 'note'
  }
}

export function securityCoverageToSarif(
  report: SecurityCoverageReport,
  specFile: string,
  rootDir: string,
  version = DEFAULT_VERSION
) {
  const usedChecks = new Set<SecurityGap['check']>()
  const specUri = toSarifUri(rootDir, specFile)

  const sarifResults = report.gaps.map(gap => {
    usedChecks.add(gap.check)
    const undocFile = gap.check === 'undocumented-endpoint-tested' ? gap.testFile : undefined
    const uri = undocFile ? toSarifUri(rootDir, undocFile) : specUri
    const startLine = Math.max(1, (undocFile ? gap.testLine : gap.line) ?? 1)
    const fp = createHash('sha256')
      .update(`${gap.check}::${gap.verb}::${gap.path}`)
      .digest('hex')
      .slice(0, 12)
    return {
      ruleId: gap.check,
      level: LEVEL[gap.severity],
      message: { text: redactSecrets(gap.detail) },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri },
          region: { startLine }
        }
      }],
      partialFingerprints: { testpulseSecurityGap: fp }
    }
  })

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'Testpulse Security Coverage',
          version,
          informationUri: 'https://github.com/testpulse-dev/testpulse',
          rules: [...usedChecks].sort().map(id => {
            const meta = SECURITY_GAP_RULES[id]
            return {
              id,
              shortDescription: { text: meta.description },
              defaultConfiguration: { level: meta.defaultLevel },
              properties: { category: 'security-coverage', tags: ['security', 'security-coverage'] }
            }
          })
        }
      },
      results: sarifResults
    }]
  }
}

export interface JsonReportMeta {
  suppressed?: number
  inlineSuppressed?: number
  baseline?: {
    existing: number
    resolved: number
    total: number
  }
}

export function toJson(results: AnalysisResult[], rootDir: string, score: number, details?: ScoreResult, meta?: JsonReportMeta) {
  return {
    score,
    ...(details ? { grade: details.grade, scoreVersion: details.version, tests: details.tests, cleanFilesPercent: details.cleanFilesPercent, findingsPer100Tests: details.findingsPer100Tests } : {}),
    ...(meta?.suppressed !== undefined ? { suppressed: meta.suppressed } : {}),
    ...(meta?.inlineSuppressed !== undefined ? { inlineSuppressed: meta.inlineSuppressed } : {}),
    ...(meta?.baseline ? { baseline: meta.baseline } : {}),
    files: results.map(r => ({
      file: path.relative(rootDir, r.file).replace(/\\/g, '/'),
      issues: r.issues.map(issue => ({
        ...issue,
        message: redactSecrets(issue.message),
        ...(issue.suggestion ? { suggestion: redactSecrets(issue.suggestion) } : {}),
        ...(issue.scenarioName ? { scenarioName: redactSecrets(issue.scenarioName) } : {})
      })),
      ...(r.tests !== undefined ? { tests: r.tests } : {}),
      ...(r.parseError ? { parseError: redactSecrets(r.parseError) } : {})
    }))
  }
}

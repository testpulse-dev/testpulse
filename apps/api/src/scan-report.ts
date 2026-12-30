import path from 'node:path'
import { redactSecrets as defaultRedactSecrets } from 'testpulse/utils/redact'
import type { CliEngine } from './cli-modules.js'

type Outcome = Awaited<ReturnType<CliEngine['analyzeDirectory']>>

/**
 * What a repository scan stores. Paths are relative to the repository (the clone lives in a temporary directory),
 * and the score comes from the CLI's own formula, so scanned and pushed runs are comparable.
 */
export function summarizeScan(
  outcome: Outcome,
  repoRoot: string,
  computeScore: CliEngine['computeScore'],
  redact: CliEngine['redactSecrets'] = defaultRedactSecrets
) {
  const relative = (file: string) => path.relative(repoRoot, file).replace(/\\/g, '/')
  const issues = outcome.results.flatMap(r => r.issues.map(i => ({
    file: relative(r.file),
    line: i.line,
    rule: i.rule,
    severity: i.severity,
    message: redact(i.message),
    fingerprint: i.fingerprint ?? null,
    scenarioName: i.scenarioName ? redact(i.scenarioName) : null
  })))
  const count = (severity: string) => issues.filter(i => i.severity === severity).length
  const critical = count('critical')
  const { score } = computeScore({
    tests: outcome.results.reduce((n, r) => n + (r.tests ?? 0), 0),
    files: outcome.results.length,
    cleanFiles: outcome.results.filter(r => r.issues.length === 0 && !r.parseError).length,
    critical,
    warning: count('warning'),
    info: count('info'),
    parseErrors: outcome.results.filter(r => Boolean(r.parseError)).length
  })
  const endpoints = (outcome.endpoints ?? []).map(e => ({
    verb: e.verb,
    path: redact(e.path),
    file: e.file ? relative(e.file) : e.file,
    line: e.line,
    scenarioName: e.scenarioName !== undefined ? redact(e.scenarioName) : e.scenarioName
  }))
  return { issues, endpoints, critical, score, filesScanned: outcome.results.length }
}

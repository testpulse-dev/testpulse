import type { AnalysisResult } from '../types.js'
import { computeScore, MIN_TESTS, type ScoreResult } from '../scoring.js'
import { oneLine } from '../utils/text.js'

export interface Summary {
  filesScanned: number
  totalIssues: number
  critical: number
  score: number
  details: ScoreResult
}

export interface BaselineSummary {
  existingCount: number
  resolvedCount: number
  baselineTotal: number
}

export interface ReportOptions {
  suppressed?: number
  inlineSuppressed?: number
  inlineSuppressedMissingReason?: number
  staleIgnoreFingerprints?: string[]
  showFingerprints?: boolean
  baseline?: BaselineSummary
}

export function reporter(results: AnalysisResult[], opts: ReportOptions = {}): Summary {
  const totalIssues = results.reduce((acc, r) => acc + r.issues.length, 0)
  const all = results.flatMap(r => r.issues)
  const critical = all.filter(i => i.severity === 'critical').length
  const warning = all.filter(i => i.severity === 'warning').length
  const info = all.filter(i => i.severity === 'info').length
  const failed = results.filter(r => r.parseError)
  const clean = results.filter(r => r.issues.length === 0 && !r.parseError).length
  const details = computeScore({
    tests: results.reduce((n, r) => n + (r.tests ?? 0), 0),
    files: results.length,
    cleanFiles: clean,
    critical,
    warning,
    info,
    parseErrors: failed.length
  })
  const score = details.score

  console.log(`Scanned ${results.length} files${opts.baseline ? ' (baseline active — showing new findings only)' : ''}\n`)

  for (const result of results) {
    if (result.issues.length === 0) continue
    console.log(`  ${oneLine(result.file)}`)
    for (const issue of result.issues) {
      const icon = issue.severity === 'critical' ? '✗' : issue.severity === 'warning' ? '⚠' : 'ℹ'
      const fp = opts.showFingerprints && issue.fingerprint ? ` · ${issue.fingerprint}` : ''
      const cat = issue.category ? ` (${issue.category})` : ''
      console.log(`    ${icon} [${issue.rule}${cat}${fp}] line ${issue.line}: ${issue.message}`)
      if (issue.suggestion) console.log(`      → ${issue.suggestion}`)
    }
    console.log()
  }

  if (failed.length > 0) {
    console.log(`Could not be analysed (${failed.length}) — these files were NOT checked:`)
    for (const r of failed) console.log(`  ! ${oneLine(r.file)}: ${r.parseError}`)
    console.log()
  }

  console.log(`Quality score: ${score}/100 (grade ${details.grade})`)
  console.log(`  Tests analysed:        ${details.tests}${details.tests < MIN_TESTS ? ` (scored as if ${MIN_TESTS})` : ''}`)
  console.log(`  Clean files:           ${details.cleanFilesPercent}% (${clean}/${results.length})`)
  console.log(`  Findings per 100 tests: ${details.findingsPer100Tests} (${critical} critical, ${warning} warning, ${info} info)`)
  if (critical > 0) {
    console.log(`Critical issues${opts.baseline ? ' (new)' : ''}: ${critical} — fix before merging`)
  }

  if (opts.baseline) {
    console.log(`Baseline debt: ${opts.baseline.existingCount} existing issue(s) in baseline (not blocking CI)`)
    if (opts.baseline.resolvedCount > 0) {
      console.log(`Baseline progress: ${opts.baseline.resolvedCount} baseline issue(s) fixed — run \`testpulse baseline --prune\` to shrink baseline`)
    }
  }

  if (opts.suppressed && opts.suppressed > 0) {
    console.log(`Suppressed via .testpulse/ignores.json: ${opts.suppressed}`)
  }

  if (opts.inlineSuppressed && opts.inlineSuppressed > 0) {
    console.log(`Suppressed inline: ${opts.inlineSuppressed}`)
  }

  if (opts.inlineSuppressedMissingReason && opts.inlineSuppressedMissingReason > 0) {
    console.log(`Ignored ${opts.inlineSuppressedMissingReason} inline suppression(s) without reason (requireIgnoreReason is enabled — add \`-- <reason>\`)`)
  }

  if (opts.staleIgnoreFingerprints && opts.staleIgnoreFingerprints.length > 0) {
    console.log(`\nStale ignores (no current issue matches these fingerprints — safe to delete):`)
    for (const fp of opts.staleIgnoreFingerprints) console.log(`  · ${fp}`)
  }

  console.log()
  return { filesScanned: results.length, totalIssues, critical, score, details }
}

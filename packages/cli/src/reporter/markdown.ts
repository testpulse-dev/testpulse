import path from 'path'
import { MIN_TESTS, type ScoreResult } from '../scoring.js'
import type { SecurityCoverageReport } from '../security/coverage.js'
import type { AnalysisResult, IssueSeverity } from '../types.js'
import { redactSecrets } from '../utils/redact.js'
import type { JsonReportMeta } from './sarif.js'

const MAX_FINDING_ROWS = 200
const SEVERITY_ORDER: Record<IssueSeverity, number> = { critical: 0, warning: 1, info: 2 }

/** Escape table-breaking characters and raw HTML delimiters for GFM/CommonMark/Jira compatibility. */
export function escapeMdCell(text: string): string {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeInlineMd(text: string): string {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function toRelPath(rootDir: string, file: string): string {
  const rel = path.relative(rootDir, file).replace(/\\/g, '/')
  return rel || path.basename(file) || file
}

export function toMarkdown(
  results: AnalysisResult[],
  rootDir: string,
  score: number,
  details: ScoreResult,
  meta?: JsonReportMeta
): string {
  const flatFindings = results.flatMap(r => {
    const rel = toRelPath(rootDir, r.file)
    return r.issues.map(issue => ({ rel, issue }))
  })
  flatFindings.sort((a, b) =>
    SEVERITY_ORDER[a.issue.severity] - SEVERITY_ORDER[b.issue.severity]
    || a.rel.localeCompare(b.rel)
    || a.issue.line - b.issue.line
  )

  const critical = flatFindings.filter(f => f.issue.severity === 'critical').length
  const warning = flatFindings.filter(f => f.issue.severity === 'warning').length
  const info = flatFindings.filter(f => f.issue.severity === 'info').length
  const failed = results.filter(r => Boolean(r.parseError))
  const clean = results.filter(r => r.issues.length === 0 && !r.parseError).length

  const lines: string[] = [
    `## Testpulse Report — ${score}/100 (Grade ${details.grade})`,
    '',
    `**Score:** ${score}/100 (Grade ${details.grade}) | **Clean files:** ${details.cleanFilesPercent}% (${clean}/${results.length}) | **Tests analysed:** ${details.tests}${details.tests < MIN_TESTS ? ` (scored as ${MIN_TESTS})` : ''} | **Findings/100 tests:** ${details.findingsPer100Tests} | **Issues:** ${critical} critical, ${warning} warning, ${info} info`,
    ''
  ]

  if (flatFindings.length === 0) {
    lines.push('No quality or security-hygiene issues found.')
    lines.push('')
  } else {
    lines.push('| Severity | File | Line | Rule | Message | Suggestion |')
    lines.push('| --- | --- | ---: | --- | --- | --- |')
    const shown = flatFindings.slice(0, MAX_FINDING_ROWS)
    for (const { rel, issue } of shown) {
      const line = Math.max(1, issue.line)
      const message = redactSecrets(issue.message)
      const scenarioName = issue.scenarioName ? redactSecrets(issue.scenarioName) : undefined
      const suggestionText = issue.suggestion ? redactSecrets(issue.suggestion) : undefined
      const msg = scenarioName
        ? `[${escapeMdCell(scenarioName)}] ${escapeMdCell(message)}`
        : escapeMdCell(message)
      const suggestion = suggestionText ? escapeMdCell(suggestionText) : '—'
      lines.push(
        `| ${escapeMdCell(issue.severity)} | \`${escapeMdCell(rel)}\` | ${line} | \`${escapeMdCell(issue.rule)}\` | ${msg} | ${suggestion} |`
      )
    }
    lines.push('')
    if (flatFindings.length > MAX_FINDING_ROWS) {
      lines.push(`_Showing first ${MAX_FINDING_ROWS} of ${flatFindings.length} findings (${flatFindings.length - MAX_FINDING_ROWS} omitted)._`)
      lines.push('')
    }
  }

  if (failed.length > 0) {
    lines.push(`### Could Not Be Analysed (${failed.length})`)
    lines.push('')
    for (const r of failed) {
      lines.push(`- \`${escapeMdCell(toRelPath(rootDir, r.file))}\`: ${escapeInlineMd(redactSecrets(r.parseError ?? ''))}`)
    }
    lines.push('')
  }

  const footerNotes: string[] = []
  if (meta?.baseline) {
    footerNotes.push(`Baseline active: ${meta.baseline.existing} existing issue(s) ignored, ${meta.baseline.resolved} resolved (${meta.baseline.total} total in baseline)`)
  }
  if (meta?.suppressed !== undefined && meta.suppressed > 0) {
    footerNotes.push(`Suppressed via .testpulse/ignores.json: ${meta.suppressed}`)
  }
  if (meta?.inlineSuppressed !== undefined && meta.inlineSuppressed > 0) {
    footerNotes.push(`Suppressed inline: ${meta.inlineSuppressed}`)
  }
  if (footerNotes.length > 0) {
    for (const note of footerNotes) lines.push(`- ${note}`)
    lines.push('')
  }

  return lines.join('\n').trimEnd() + '\n'
}

export function securityCoverageToMarkdown(
  report: SecurityCoverageReport,
  diff?: { baseRef: string; changedOperations: number; totalOperations: number }
): string {
  const mark = (applicable: boolean, ok: boolean) => (!applicable ? '·' : ok ? '✓' : '✗')
  const lines: string[] = [
    `## Testpulse Security Coverage: ${report.coveragePct}% (${report.satisfiedChecks}/${report.applicableChecks} applicable checks)`,
    ''
  ]

  if (diff) {
    lines.push(`**Diff vs \`${escapeMdCell(diff.baseRef)}\`:** ${diff.changedOperations}/${diff.totalOperations} operation(s) changed`)
    lines.push('')
  }

  if (report.rows.length > 0) {
    lines.push('| Endpoint | Auth | 401 | 403 | BOLA | INPUT |')
    lines.push('| --- | :---: | :---: | :---: | :---: | :---: |')
    for (const r of report.rows.slice(0, MAX_FINDING_ROWS)) {
      const endpoint = escapeMdCell(`${r.verb} ${r.path}`)
      lines.push(
        `| \`${endpoint}\` | ${r.secured ? '🔒' : '—'} | ${mark(r.applicable.unauth, r.covered.unauth)} | ${mark(r.applicable.forbidden, r.covered.forbidden)} | ${mark(r.applicable['cross-user'], r.covered['cross-user'])} | ${mark(r.applicable['invalid-input'], r.covered['invalid-input'])} |`
      )
    }
    if (report.rows.length > MAX_FINDING_ROWS) {
      lines.push(`| _… ${report.rows.length - MAX_FINDING_ROWS} more endpoint(s) omitted_ | | | | | |`)
    }
    lines.push('')
  }

  const gaps = [...report.gaps].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.path.localeCompare(b.path)
  )

  if (gaps.length === 0) {
    lines.push('No security coverage gaps detected.')
    lines.push('')
  } else {
    const crit = gaps.filter(g => g.severity === 'critical').length
    const warn = gaps.filter(g => g.severity === 'warning').length
    const info = gaps.filter(g => g.severity === 'info').length
    lines.push(`### Security Gaps (${gaps.length}: ${crit} critical, ${warn} warning, ${info} info)`)
    lines.push('')
    lines.push('| Severity | Check | Endpoint | Detail |')
    lines.push('| --- | --- | --- | --- |')
    for (const g of gaps.slice(0, MAX_FINDING_ROWS)) {
      lines.push(
        `| ${escapeMdCell(g.severity)} | \`${escapeMdCell(g.check)}\` | \`${escapeMdCell(`${g.verb} ${g.path}`)}\` | ${escapeMdCell(redactSecrets(g.detail))} |`
      )
    }
    if (gaps.length > MAX_FINDING_ROWS) {
      lines.push(`| _… ${gaps.length - MAX_FINDING_ROWS} more gap(s) omitted_ | | | |`)
    }
    lines.push('')
  }

  return lines.join('\n').trimEnd() + '\n'
}

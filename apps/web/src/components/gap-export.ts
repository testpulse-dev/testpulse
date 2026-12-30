import type { GapSuggestion } from '../api.js'

export function triggerDownload(content: string, filename: string, mime = 'text/plain'): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 500)
}

function severityEmoji(sev: string): string {
  if (sev === 'critical') return '🔴'
  if (sev === 'warning') return '🟡'
  return '🔵'
}

function singleLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, ' ')
}

function escapeMdInline(value: string): string {
  return singleLine(value)
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\[\]])/g, '\\$1')
    .replace(/`/g, '&#96;')
}

/** Wraps single-line text in a CommonMark code span using a fence strictly longer than any internal backtick run. */
export function mdCodeSpan(value: string): string {
  const text = singleLine(value)
  let maxRun = 0
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length
  }
  const fence = '`'.repeat(maxRun + 1)
  const needsPad =
    text.startsWith('`') ||
    text.endsWith('`') ||
    ((text.startsWith(' ') || text.endsWith(' ')) && text.trim().length > 0)
  const padded = needsPad ? ` ${text} ` : text
  return `${fence}${padded}${fence}`
}

function codeFenceFor(lines: string[]): string {
  let maxRun = 2
  for (const line of lines) {
    for (const match of line.matchAll(/`+/g)) {
      if (match[0].length > maxRun) maxRun = match[0].length
    }
  }
  return '`'.repeat(maxRun + 1)
}

export function formatSuggestionsAsMarkdown(
  projectSlug: string,
  suggestions: GapSuggestion[]
): string {
  const byEndpoint = new Map<string, GapSuggestion[]>()
  for (const s of suggestions) {
    const key = `${singleLine(s.targetVerb)} ${singleLine(s.targetPath)}`
    const bucket = byEndpoint.get(key) ?? []
    bucket.push(s)
    byEndpoint.set(key, bucket)
  }

  const lines: string[] = []
  lines.push(`# Testpulse — gap analysis for ${mdCodeSpan(projectSlug)}`)
  lines.push('')
  lines.push(`Generated on ${new Date().toISOString().slice(0, 10)}. ${suggestions.length} suggested missing tests across ${byEndpoint.size} endpoints.`)
  lines.push('')
  lines.push('> Suggestions are heuristic (Claude Haiku). Human-review before acting.')
  lines.push('')

  const counts = suggestions.reduce<Record<string, number>>((acc, s) => {
    acc[s.severity] = (acc[s.severity] ?? 0) + 1
    return acc
  }, {})
  lines.push(`**Severity breakdown:** 🔴 ${counts.critical ?? 0} critical · 🟡 ${counts.warning ?? 0} warning · 🔵 ${counts.info ?? 0} info`)
  lines.push('')
  lines.push('---')
  lines.push('')

  for (const [endpoint, items] of byEndpoint) {
    const first = items[0]
    lines.push(`## ${mdCodeSpan(endpoint)}`)
    if (first.targetSummary) lines.push(`_${escapeMdInline(first.targetSummary)}_`)
    if (first.targetDomain) lines.push(`Domain: ${mdCodeSpan(first.targetDomain)}`)
    lines.push('')

    for (const s of items) {
      const cleanSteps = s.steps.map(singleLine)
      const fence = codeFenceFor(cleanSteps)
      lines.push(`### ${severityEmoji(s.severity)} ${escapeMdInline(s.title)}`)
      lines.push('')
      if (s.rationale) {
        lines.push(`**Why it matters:** ${escapeMdInline(s.rationale)}`)
        lines.push('')
      }
      lines.push(`${fence}gherkin`)
      for (const step of cleanSteps) lines.push(step)
      lines.push(fence)
      lines.push('')
    }
    lines.push('---')
    lines.push('')
  }

  return lines.join('\n')
}

function safeFilenameFor(endpoint: string, title: string): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return `${clean(endpoint)}__${clean(title).slice(0, 50)}.feature`
}

export function formatSuggestionAsFeature(s: GapSuggestion): { filename: string; content: string } {
  const endpointLabel = `${singleLine(s.targetVerb)} ${singleLine(s.targetPath)}`
  const title = singleLine(s.title)
  const severity = singleLine(String(s.severity))
  const safeSeverityTag = severity.replace(/[^a-z0-9_-]/gi, '') || 'info'
  const lines: string[] = []
  lines.push('# Auto-scaffolded by Testpulse gap analysis (Claude Haiku suggestion).')
  lines.push('# REVIEW BEFORE RUNNING: heuristic LLM output — verify steps, URLs, and assertions manually.')
  lines.push(`# Severity: ${severity}`)
  if (s.rationale) lines.push(`# Rationale: ${singleLine(s.rationale)}`)
  lines.push('')
  lines.push(`@testpulse-suggestion @${safeSeverityTag}`)
  lines.push(`Feature: ${title}`)
  lines.push('')
  lines.push(`  # Endpoint: ${endpointLabel}`)
  if (s.targetSummary) lines.push(`  # Summary: ${singleLine(s.targetSummary)}`)
  lines.push('')
  lines.push(`  Scenario: ${title}`)
  for (const step of s.steps) lines.push(`    ${singleLine(step)}`)
  lines.push('')

  return {
    filename: safeFilenameFor(endpointLabel, title),
    content: lines.join('\n')
  }
}

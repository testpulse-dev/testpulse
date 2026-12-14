export interface InlineDirective {
  /** 1-based line number where the comment appears. */
  commentLine: number
  /** 1-based line number of the code line this directive targets. */
  targetLine: number
  rules: Set<string>
  reason?: string
}

const JS_DIRECTIVE_RE = /^\s*\/\/\s*testpulse-disable-next-line\s+(.+?)\s*$/
const HASH_DIRECTIVE_RE = /^\s*#\s*testpulse-disable-next-line\s+(.+?)\s*$/

/**
 * Parse `testpulse-disable-next-line` directives in a test file.
 * - JS/TS/Java: `// testpulse-disable-next-line <rule-id>[, <rule-id>] [-- reason]`
 * - Karate/Gherkin (`.feature`): `# testpulse-disable-next-line <rule-id>[, <rule-id>] [-- reason]`
 *
 * Stacked consecutive directive lines immediately above a line all apply to that same target line.
 */
export function parseInlineDirectives(sourceLines: string[], filePath: string): Map<number, InlineDirective[]> {
  const isFeature = filePath.endsWith('.feature')
  const re = isFeature ? HASH_DIRECTIVE_RE : JS_DIRECTIVE_RE
  const byTargetLine = new Map<number, InlineDirective[]>()

  const parsedLines: Array<{ commentLine: number; rules: Set<string>; reason?: string } | null> = sourceLines.map((line, idx) => {
    const m = re.exec(line)
    if (!m) return null
    const body = m[1]
    const dashIdx = body.indexOf('--')
    const rulesPart = (dashIdx >= 0 ? body.slice(0, dashIdx) : body).trim()
    const reasonPart = dashIdx >= 0 ? body.slice(dashIdx + 2).trim() : undefined
    const rules = new Set(
      rulesPart
        .split(',')
        .map(r => r.trim())
        .filter(r => /^[a-z0-9-]+$/i.test(r))
    )
    if (rules.size === 0) return null
    return {
      commentLine: idx + 1,
      rules,
      ...(reasonPart ? { reason: reasonPart } : {})
    }
  })

  for (let i = 0; i < parsedLines.length; i++) {
    const entry = parsedLines[i]
    if (!entry) continue
    // Walk past any immediately following stacked directive lines to reach the actual target line.
    let targetIdx = i + 1
    while (targetIdx < parsedLines.length && parsedLines[targetIdx] !== null) {
      targetIdx++
    }
    if (targetIdx >= sourceLines.length) continue
    const targetLine = targetIdx + 1
    const existing = byTargetLine.get(targetLine) ?? []
    existing.push({
      commentLine: entry.commentLine,
      targetLine,
      rules: entry.rules,
      ...(entry.reason ? { reason: entry.reason } : {})
    })
    byTargetLine.set(targetLine, existing)
  }

  return byTargetLine
}

export type InlineSuppressionResult =
  | { suppressed: true; directive: InlineDirective }
  | { suppressed: false; missingReason: boolean }

export function checkInlineSuppression(
  directivesByLine: Map<number, InlineDirective[]>,
  line: number,
  ruleId: string,
  requireReason: boolean
): InlineSuppressionResult {
  const directives = directivesByLine.get(line)
  if (!directives || directives.length === 0) {
    return { suppressed: false, missingReason: false }
  }
  let sawMissingReason = false
  for (const d of directives) {
    if (!d.rules.has(ruleId)) continue
    if (requireReason && !d.reason) {
      sawMissingReason = true
      continue
    }
    return { suppressed: true, directive: d }
  }
  return { suppressed: false, missingReason: sawMissingReason }
}

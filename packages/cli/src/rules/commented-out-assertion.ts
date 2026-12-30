import type { Issue } from '../types.js'

const EXPECT_ASSERT_RE = /^(?:await[ \t]+)?expect[ \t]*\(/
const CYPRESS_ASSERT_RE = /^cy\.(?:(?:contains|find(?:All)?By[A-Z]\w*)[ \t]*\(|[a-zA-Z_]\w*[^\r\n]{0,200}\.(?:should|and)[ \t]*\()/

function classifyCommentedAssertion(segment: string): 'expect' | 'cypress' | null {
  const cleaned = segment.replace(/^[ \t]*(?:(?:\*+|\/+)[ \t]*)?/, '').trim()
  if (cleaned.length === 0) return null
  if (EXPECT_ASSERT_RE.test(cleaned)) return 'expect'
  if (CYPRESS_ASSERT_RE.test(cleaned)) return 'cypress'
  return null
}

export function commentedOutAssertion(source: string): Issue[] {
  const issues: Issue[] = []
  const lines = source.split(/\r?\n/)
  let inBlockComment = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let j = 0
    let seenCodeBefore = false
    let matchKind: 'expect' | 'cypress' | null = null

    while (j < line.length) {
      if (inBlockComment) {
        const end = line.indexOf('*/', j)
        const segment = end === -1 ? line.slice(j) : line.slice(j, end)
        if (!matchKind) matchKind = classifyCommentedAssertion(segment)
        if (end === -1) {
          j = line.length
        } else {
          inBlockComment = false
          j = end + 2
        }
        continue
      }

      const ch = line[j]
      if (ch === ' ' || ch === '\t') {
        j++
        continue
      }

      // Skip single-line string / template literals so '/* expect(x) */' is never treated as a comment
      if (ch === "'" || ch === '"' || ch === '`') {
        seenCodeBefore = true
        j++
        while (j < line.length) {
          if (line[j] === '\\' && j + 1 < line.length) { j += 2; continue }
          if (line[j] === ch) { j++; break }
          j++
        }
        continue
      }

      if (ch === '/' && line[j + 1] === '/') {
        if (!seenCodeBefore && !matchKind) {
          const rest = line.slice(j + 2).replace(/^\/+/, '')
          matchKind = classifyCommentedAssertion(rest)
        }
        break
      }

      if (ch === '/' && line[j + 1] === '*') {
        inBlockComment = true
        j += 2
        continue
      }

      seenCodeBefore = true
      j++
    }

    if (matchKind) {
      issues.push({
        rule: 'commented-out-assertion',
        severity: 'warning',
        message: matchKind === 'cypress'
          ? 'Commented-out Cypress assertion — assertion is not running'
          : 'Commented-out expect() — assertion is not running',
        line: i + 1,
        category: 'ai-slop',
        suggestion: 'Uncomment or delete this assertion'
      })
    }
  }

  return issues
}

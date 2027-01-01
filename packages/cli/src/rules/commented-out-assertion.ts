import { advanceLiteral, type LexState } from '../security/classify.js'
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
  if (!source.includes('//') && !source.includes('/*')) return []
  const issues: Issue[] = []
  const lexState: LexState = { noRegexUntil: 0 }
  let lineNo = 1
  let seenCodeBefore = false
  let matchKind: 'expect' | 'cypress' | null = null

  const flushLine = () => {
    if (matchKind) {
      issues.push({
        rule: 'commented-out-assertion',
        severity: 'warning',
        message: matchKind === 'cypress'
          ? 'Commented-out Cypress assertion — assertion is not running'
          : 'Commented-out expect() — assertion is not running',
        line: lineNo,
        category: 'ai-slop',
        suggestion: 'Uncomment or delete this assertion'
      })
      matchKind = null
    }
  }

  let i = 0
  while (i < source.length) {
    const ch = source[i]

    if (ch === '\n') {
      flushLine()
      lineNo++
      seenCodeBefore = false
      i++
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++
      continue
    }

    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2)
      const end = nl === -1 ? source.length : nl
      if (!seenCodeBefore && !matchKind) {
        const rest = source.slice(i + 2, end).replace(/^\/+/, '')
        matchKind = classifyCommentedAssertion(rest)
      }
      i = end
      continue
    }

    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < source.length) {
        const endStar = source.indexOf('*/', i)
        const nl = source.indexOf('\n', i)
        if (endStar !== -1 && (nl === -1 || endStar < nl)) {
          if (!matchKind) matchKind = classifyCommentedAssertion(source.slice(i, endStar))
          i = endStar + 2
          break
        }
        if (nl !== -1) {
          if (!matchKind) matchKind = classifyCommentedAssertion(source.slice(i, nl))
          flushLine()
          lineNo++
          seenCodeBefore = false
          i = nl + 1
          continue
        }
        if (!matchKind) matchKind = classifyCommentedAssertion(source.slice(i))
        i = source.length
        break
      }
      continue
    }

    if (ch === "'" || ch === '"' || ch === '`' || ch === '/') {
      const litEnd = advanceLiteral(
        source,
        i,
        { tripleQuotes: false, regexLiterals: true, templateLiterals: true },
        lexState
      )
      if (litEnd !== null) {
        if (ch === '`') {
          let nl = source.indexOf('\n', i + 1)
          while (nl !== -1 && nl < litEnd) {
            flushLine()
            lineNo++
            seenCodeBefore = false
            nl = source.indexOf('\n', nl + 1)
          }
        }
        seenCodeBefore = true
        i = litEnd
        continue
      }
    }

    seenCodeBefore = true
    i++
  }

  flushLine()
  return issues
}

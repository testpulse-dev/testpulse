import type { KarateStep } from '../parsers/karate.js'

export type TestKind = 'happy' | 'unauth' | 'forbidden' | 'cross-user' | 'invalid-input'

const STATUS_RE = /^status\s+(\d{3})\b/
const RESPONSE_STATUS_EQ_RE = /\bresponseStatus\s*==\s*(\d{3})\b/g
const AUTH_HEADER_NAMES = '(?:authorization|cookie|x[-_]?api[-_]?key|x[-_]?auth[-_\\w]*|x[-_]?access[-_]?token|x[-_]?session[-_\\w]*|x[-_]?user[-_\\w]*|x[-_]?csrf[-_\\w]*)'
const AUTH_RE = new RegExp(
  `\\bauthorization\\b|\\bbearer\\s|\\bapi[-_]?key\\b|\\bcookie\\b|\\baccess[-_]?token\\b|\\bauth\\w*\\s*=|\\bauth\\s*\\(|(?<![/'"])\\blogin(?:as|with|user)?\\s*\\(|\\btokens?\\b|\\buser[_-]?b\\b|\\bviewer\\b|\\bsession\\b|\\bheader\\s+${AUTH_HEADER_NAMES}\\b|\\bheaders\\s*:\\s*\\{[^}]*['"]?${AUTH_HEADER_NAMES}['"]?\\s*:`,
  'i'
)
const NEGATED_AUTH_RE = /\b(?:no|without|missing|invalid|expired|bad|wrong)\s+(?:auth\w*|tokens?|credentials?|api[-\s]?key|bearer|sessions?|cookies?)\b/gi
const CROSS_USER_RE = /\b(other|another|different|foreign|someone[\s_-]*else'?s?|second|unrelated)[\s_-]*(user|tenant|account|customer|owner|org)|cross[-\s]?(tenant|user|account)|not\s+(owned|own)|belong(s|ing)?\s+to\s+(another|other|someone)|idor|bola/i
const NO_AUTH_RE = /\b(no|without|missing|invalid|expired|bad|wrong)\s+(auth\w*|token|credentials?|api[-\s]?key|bearer)\b|unauthenti\w+|unauthori[sz]ed/i
const REGEX_PREFIX_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do'])

export interface LexOptions {
  slashComments?: boolean
  hashComments?: boolean
  tripleQuotes?: boolean
  regexLiterals?: boolean
}

function canStartRegex(text: string, slashIdx: number): boolean {
  let j = slashIdx - 1
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j--
  if (j < 0) return true
  const ch = text[j]
  if ('([=,;:!?&|+{}\n~^-*%<>'.includes(ch)) return true
  if (/[A-Za-z_$]/.test(ch)) {
    let start = j
    while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) start--
    return REGEX_PREFIX_KEYWORDS.has(text.slice(start, j + 1))
  }
  return false
}

/**
 * If `text[idx]` begins a string literal (or triple-quoted / JS regex literal when enabled),
 * return the exclusive end index after that literal; otherwise return `null`.
 */
export function advanceLiteral(text: string, idx: number, opts: Pick<LexOptions, 'tripleQuotes' | 'regexLiterals'> = {}): number | null {
  const ch = text[idx]
  if (opts.tripleQuotes && (ch === '"' || ch === "'") && text.startsWith(ch.repeat(3), idx)) {
    const delim = ch.repeat(3)
    let i = idx + 3
    while (i < text.length) {
      if (text[i] === '\\' && i + 1 < text.length) { i += 2; continue }
      if (text.startsWith(delim, i)) return i + 3
      i++
    }
    return text.length
  }

  if (ch === "'" || ch === '"' || ch === '`') {
    const quote = ch
    const allowNewline = quote === '`'
    let i = idx + 1
    while (i < text.length) {
      const c = text[i]
      if (!allowNewline && c === '\n') return i
      if (c === '\\' && i + 1 < text.length) { i += 2; continue }
      i++
      if (c === quote) return i
    }
    return text.length
  }

  if (opts.regexLiterals && ch === '/' && text[idx + 1] !== '/' && text[idx + 1] !== '*' && canStartRegex(text, idx)) {
    let i = idx + 1
    let inClass = false
    while (i < text.length) {
      const c = text[i]
      if (c === '\n') return null
      if (c === '\\' && i + 1 < text.length) { i += 2; continue }
      if (c === '[') inClass = true
      else if (c === ']') inClass = false
      else if (c === '/' && !inClass) {
        i++
        while (i < text.length && /[a-z]/i.test(text[i])) i++
        return i
      }
      i++
    }
    return null
  }

  return null
}

/**
 * Normalize a homogeneous array/disjunction of expected HTTP statuses into a representative code.
 * Returns null for empty, invalid, or mixed 2xx/4xx/5xx sets.
 */
export function normalizeHomogeneousStatusSet(statuses: number[]): number | null {
  if (statuses.length === 0) return null
  if (!statuses.every(s => Number.isInteger(s) && s >= 100 && s <= 599)) return null
  if (statuses.every(s => s === 401)) return 401
  if (statuses.every(s => s === 404)) return 404
  if (statuses.every(s => s === 403 || s === 404)) return 403
  if (statuses.every(s => s === 400 || s === 422)) return 400
  if (statuses.every(s => s >= 200 && s < 300)) return statuses[0]
  return null
}

/** Extract an expected HTTP status from a single Karate step (`status 401`, `assert responseStatus == 403 || ...`). */
export function extractKarateStatus(stepText: string): number | null {
  const direct = STATUS_RE.exec(stepText)
  if (direct) return Number(direct[1])
  const codes: number[] = []
  RESPONSE_STATUS_EQ_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = RESPONSE_STATUS_EQ_RE.exec(stepText)) !== null) {
    codes.push(Number(m[1]))
  }
  return codes.length > 0 ? normalizeHomogeneousStatusSet(codes) : null
}

/**
 * Strip language-appropriate comments while preserving string, triple-quoted, and regex literals intact.
 * Defaults to JS/TS/Java (`slashComments: true`, `hashComments: false`, plus safe line-start `# ` stripping).
 */
export function stripCommentsForClassification(text: string, opts: Pick<LexOptions, 'slashComments' | 'hashComments'> = {}): string {
  const slashComments = opts.slashComments ?? true
  const hashComments = opts.hashComments ?? false
  const tripleQuotes = hashComments && !slashComments
  const regexLiterals = slashComments
  let out = ''
  let i = 0
  let atLineStart = true
  let prevWasSpace = true

  while (i < text.length) {
    const litEnd = advanceLiteral(text, i, { tripleQuotes, regexLiterals })
    if (litEnd !== null) {
      out += text.slice(i, litEnd)
      atLineStart = litEnd > i && text[litEnd - 1] === '\n'
      prevWasSpace = false
      i = litEnd
      continue
    }

    const ch = text[i]
    const next = text[i + 1]

    if (slashComments && ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      out += ' '
      prevWasSpace = true
      continue
    }

    if (slashComments && ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n'
        i++
      }
      if (i < text.length) i += 2
      out += ' '
      prevWasSpace = true
      continue
    }

    if (
      ch === '#' &&
      next !== '(' &&
      ((hashComments && prevWasSpace) || (atLineStart && (next === ' ' || next === '\t' || next === '\r' || next === '\n' || next === undefined)))
    ) {
      i++
      while (i < text.length && text[i] !== '\n') i++
      out += ' '
      prevWasSpace = true
      continue
    }

    out += ch
    if (ch === '\n') {
      atLineStart = true
      prevWasSpace = true
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      prevWasSpace = true
    } else {
      atLineStart = false
      prevWasSpace = false
    }
    i++
  }

  return out
}

export interface CallContext {
  scenarioName: string
  steps: KarateStep[]
  methodIndex: number
  nextBoundaryIndex: number
  backgroundSteps?: KarateStep[]
}

/** Classify one HTTP call inside a Karate scenario. Pure heuristic, no I/O. */
export function classifyCall(ctx: CallContext): { kinds: TestKind[]; status: number | null } {
  const { steps, methodIndex, nextBoundaryIndex, scenarioName, backgroundSteps } = ctx

  let status: number | null = null
  for (let i = methodIndex + 1; i < nextBoundaryIndex; i++) {
    const parsed = extractKarateStatus(steps[i].text)
    if (parsed !== null) { status = parsed; break }
  }

  const before = steps.slice(0, methodIndex).map(s => s.text).join('\n')
  const backgroundText = (backgroundSteps ?? []).map(s => s.text).join('\n')
  const kinds = classifyOutcome(
    { status, scenarioName, contextText: before, backgroundText },
    { slashComments: false, hashComments: true }
  )
  return { kinds, status }
}

const KARATE_ACTIVE_BG_RE = /^\s*(?:\*\s*)?(?:headers?|configure\s+headers|call(?:once)?\b)/i

/** Shared by Karate and Playwright: turn an observed expected status + hints into test kinds. */
export function classifyOutcome(
  o: { status: number | null; scenarioName: string; contextText: string; backgroundText?: string },
  opts?: Pick<LexOptions, 'slashComments' | 'hashComments'>
): TestKind[] {
  const { status, scenarioName, contextText, backgroundText = '' } = o
  const cleanContext = stripCommentsForClassification(contextText, opts)
  const cleanBg = backgroundText ? stripCommentsForClassification(backgroundText, opts) : ''
  // Only active Background directives (header/headers/configure headers/call) apply to every scenario;
  // variable definitions (* def otherUserToken = ...) must not pollute unrelated scenarios.
  const activeBg = cleanBg
    ? cleanBg.split('\n').filter(line => KARATE_ACTIVE_BG_RE.test(line)).join('\n')
    : ''
  const combinedContext = activeBg ? `${activeBg}\n${cleanContext}` : cleanContext
  const hasAuth = AUTH_RE.test(combinedContext.replace(NEGATED_AUTH_RE, ''))
  const crossHint = CROSS_USER_RE.test(scenarioName) || CROSS_USER_RE.test(combinedContext)
  const noAuthHint = NO_AUTH_RE.test(scenarioName)

  const kinds: TestKind[] = []
  if (status === 401 || (status === 403 && noAuthHint && !hasAuth)) kinds.push('unauth')
  else if (status === 403) {
    kinds.push(crossHint ? 'cross-user' : 'forbidden')
  } else if (status === 404) {
    // Require an auth signal when code context is present so unauthenticated 404 tests never count as BOLA.
    if (crossHint && !noAuthHint && (hasAuth || combinedContext.trim() === '')) kinds.push('cross-user')
  } else if (status === 400 || status === 422) kinds.push('invalid-input')
  else if (status !== null && status >= 200 && status < 300) kinds.push('happy')
  else if (status === null) kinds.push('happy') // unknown outcome: counts as plain coverage only
  return kinds
}

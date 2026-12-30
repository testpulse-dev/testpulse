import type { KarateStep } from '../parsers/karate.js'

export type TestKind = 'happy' | 'unauth' | 'forbidden' | 'cross-user' | 'invalid-input'

const STATUS_RE = /^status\s+(\d{3})\b/
const RESPONSE_STATUS_EQ_RE = /\bresponseStatus\s*==\s*(\d{3})\b/g
const MATCH_STATUS_SET_RE = /\bmatch\s+\[\s*(\d{3}(?:\s*,\s*\d{3})*)\s*\]\s+contains\s+responseStatus\b/
const AUTH_HEADER_NAMES = '(?:authorization|cookie|x[-_]?api[-_]?key|x[-_]?auth[-_\\w]*|x[-_]?access[-_]?token|x[-_]?session[-_\\w]*|x[-_]?user[-_\\w]*|x[-_]?csrf[-_\\w]*)'
const AUTH_RE = new RegExp(
  `\\bauthorization\\b|\\bbearer\\s|\\bapi[-_]?key\\b|\\bcookie\\b|\\baccess[-_]?token\\b|\\bauth\\w*\\s{0,10}=|\\bauth\\s{0,10}\\(|(?<![/'"])\\blogin(?:as|with|user)?\\s{0,10}\\(|\\btokens?\\b|\\buser[_-]?b\\b|\\bviewer\\b|\\bsession\\b|\\bheader\\s{1,10}${AUTH_HEADER_NAMES}\\b|\\bheaders\\s{0,10}:\\s{0,10}\\{[^}{]{0,500}['"]?${AUTH_HEADER_NAMES}['"]?\\s{0,10}:`,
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
  templateLiterals?: boolean
}

export interface LexState {
  noRegexUntil: number
}

function canStartRegex(text: string, slashIdx: number): boolean {
  let j = slashIdx - 1
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j--
  if (j < 0) return true
  const ch = text[j]
  if (ch === '<' && j === slashIdx - 1 && /[A-Za-z_>$]/.test(text[slashIdx + 1] ?? '')) return false
  if ('([=,;:!?&|+{}\n~^-*%<>'.includes(ch)) return true
  if (/[A-Za-z_$]/.test(ch)) {
    let start = j
    const minStart = Math.max(0, j - 6)
    while (start > minStart && /[A-Za-z0-9_$]/.test(text[start - 1])) start--
    if (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) return false
    return REGEX_PREFIX_KEYWORDS.has(text.slice(start, j + 1))
  }
  return false
}

/**
 * Advance past a JS/TS template literal starting at `startIdx` (`\``), tracking nested `${ ... }`
 * interpolations, nested template literals, and inner `{ ... }` blocks via an explicit stack.
 */
export function advanceTemplateLiteral(text: string, startIdx: number, state?: LexState): number {
  const lexState = state ?? { noRegexUntil: 0 }
  const stack: Array<'tpl' | { braces: number }> = ['tpl']
  let i = startIdx + 1
  while (i < text.length && stack.length > 0) {
    const top = stack[stack.length - 1]
    const ch = text[i]
    if (top === 'tpl') {
      if (ch === '\\' && i + 1 < text.length) { i += 2; continue }
      if (ch === '`') { stack.pop(); i++; continue }
      if (ch === '$' && text[i + 1] === '{') { stack.push({ braces: 1 }); i += 2; continue }
      i++
    } else {
      if (ch === '`') { stack.push('tpl'); i++; continue }
      if (ch === '/' && text[i + 1] === '/') {
        i += 2
        while (i < text.length && text[i] !== '\n') i++
        continue
      }
      if (ch === '/' && text[i + 1] === '*') {
        i += 2
        while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
        if (i < text.length) i += 2
        continue
      }
      if (ch === "'" || ch === '"' || ch === '/') {
        const litEnd = advanceLiteral(text, i, { tripleQuotes: false, regexLiterals: true, templateLiterals: true }, lexState)
        if (litEnd !== null) { i = litEnd; continue }
      }
      if (ch === '{') { top.braces++; i++; continue }
      if (ch === '}') {
        top.braces--
        if (top.braces === 0) stack.pop()
        i++
        continue
      }
      i++
    }
  }
  return i
}

/**
 * If `text[idx]` begins a string literal (or triple-quoted / JS template / JS regex literal when enabled),
 * return the exclusive end index after that literal; otherwise return `null`.
 */
export function advanceLiteral(
  text: string,
  idx: number,
  opts: Pick<LexOptions, 'tripleQuotes' | 'regexLiterals' | 'templateLiterals'> = {},
  state?: LexState
): number | null {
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

  if (ch === '`') {
    if (opts.templateLiterals) return advanceTemplateLiteral(text, idx, state)
    if (opts.templateLiterals === false) return null
    let i = idx + 1
    while (i < text.length) {
      const c = text[i]
      if (c === '\\' && i + 1 < text.length) { i += 2; continue }
      i++
      if (c === '`') return i
    }
    return text.length
  }

  if (ch === "'" || ch === '"') {
    const quote = ch
    let i = idx + 1
    while (i < text.length) {
      const c = text[i]
      if (c === '\n') return i
      if (c === '\\' && i + 1 < text.length) { i += 2; continue }
      i++
      if (c === quote) return i
    }
    return text.length
  }

  if (
    opts.regexLiterals &&
    ch === '/' &&
    text[idx + 1] !== '/' &&
    text[idx + 1] !== '*' &&
    (!state || idx >= state.noRegexUntil) &&
    canStartRegex(text, idx)
  ) {
    let i = idx + 1
    let inClass = false
    while (i < text.length) {
      const c = text[i]
      if (c === '\n') {
        if (state) state.noRegexUntil = i
        return null
      }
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
    if (state) state.noRegexUntil = text.length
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

/** Extract an expected HTTP status from a single Karate step (`status 401`, `assert responseStatus == 403 || ...`, `match [403, 404] contains responseStatus`). */
export function extractKarateStatus(stepText: string): number | null {
  const direct = STATUS_RE.exec(stepText)
  if (direct) return Number(direct[1])
  const matchSet = MATCH_STATUS_SET_RE.exec(stepText)
  if (matchSet) {
    const setCodes = matchSet[1].split(',').map(s => Number(s.trim()))
    return normalizeHomogeneousStatusSet(setCodes)
  }
  const codes: number[] = []
  RESPONSE_STATUS_EQ_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = RESPONSE_STATUS_EQ_RE.exec(stepText)) !== null) {
    codes.push(Number(m[1]))
  }
  return codes.length > 0 ? normalizeHomogeneousStatusSet(codes) : null
}

/**
 * Strip quoted URL/path literals (`'/api/tokens/42'`, `` `/api/sessions/${id}` ``, Karate `path '/tokens'`)
 * before running `AUTH_RE` so resource path nouns never flip `hasAuth` on unauthenticated requests.
 * Preserves query strings (`?...`) so query-carried auth tokens still register.
 */
const KY_VERB_CALL_RE = /\bky\.(?:get|post|put|patch|delete|head)\s{0,10}\(\s{0,10}$/i
const HTTP_VERB_CALL_RE = /\.(?:get|post|put|patch|delete|head)\s{0,10}\(\s{0,10}$/i
const RELATIVE_URL_PATH_RE = /^[A-Za-z0-9._-]+\/[^\s]*$/

function stripUrlPathLiteralsForAuth(text: string): string {
  const withoutKaratePaths = text.replace(
    /^([ \t]*(?:(?:\*|Given|When|And|But)[ \t]+)?(?:path|url)[ \t]+)([^\r\n?]*)/gim,
    '$1'
  )
  if (!withoutKaratePaths.includes("'") && !withoutKaratePaths.includes('"') && !withoutKaratePaths.includes('`')) {
    return withoutKaratePaths
  }
  const lexState: LexState = { noRegexUntil: 0 }
  let out = ''
  let i = 0
  while (i < withoutKaratePaths.length) {
    const ch = withoutKaratePaths[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = ch === '`'
        ? advanceTemplateLiteral(withoutKaratePaths, i, lexState)
        : (advanceLiteral(withoutKaratePaths, i, { tripleQuotes: false, regexLiterals: false, templateLiterals: false }) ?? i + 1)
      const hasClose = end > i + 1 && withoutKaratePaths[end - 1] === ch
      const inner = withoutKaratePaths.slice(i + 1, hasClose ? end - 1 : end)
      let looksLikeUrlPath =
        inner.startsWith('/') ||
        /^https?:\/\//i.test(inner) ||
        (ch === '`' && /^\$\{[^}\r\n]{1,100}\}\//.test(inner))
      if (!looksLikeUrlPath && i > 0) {
        const before = withoutKaratePaths.slice(Math.max(0, i - 64), i)
        if (KY_VERB_CALL_RE.test(before) || (HTTP_VERB_CALL_RE.test(before) && RELATIVE_URL_PATH_RE.test(inner))) {
          looksLikeUrlPath = true
        }
      }
      if (looksLikeUrlPath) {
        const qIdx = inner.indexOf('?')
        out += qIdx >= 0 ? `${ch}${inner.slice(qIdx)}${ch}` : `${ch}${ch}`
      } else {
        out += withoutKaratePaths.slice(i, end)
      }
      i = end
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Strip language-appropriate comments while preserving string, triple-quoted, and regex literals intact.
 * Defaults to JS/TS/Java (`slashComments: true`, `hashComments: false`, plus safe line-start `# ` stripping).
 */
export function stripCommentsForClassification(text: string, opts: LexOptions = {}): string {
  if (!text.includes('//') && !text.includes('/*') && !text.includes('#')) return text
  const slashComments = opts.slashComments ?? true
  const hashComments = opts.hashComments ?? false
  const tripleQuotes = opts.tripleQuotes ?? (hashComments && !slashComments)
  const regexLiterals = opts.regexLiterals ?? slashComments
  const templateLiterals = opts.templateLiterals ?? (slashComments && regexLiterals)
  const lexState: LexState = { noRegexUntil: 0 }
  let out = ''
  let i = 0
  let atLineStart = true
  let prevWasSpace = true

  while (i < text.length) {
    const litEnd = advanceLiteral(text, i, { tripleQuotes, regexLiterals, templateLiterals }, lexState)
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

/**
 * Strip `/* ... *\/`, `// ...` (excluding unquoted URL `://`), and line-start `#` comments in a single
 * linear pass while skipping regex literals (`/[/*]/`), single/double strings, `"""` text blocks, and
 * multi-line/nested template literals, preserving 1-to-1 line numbers.
 */
export function stripCommentsPreservingLines(source: string): string {
  if (!source.includes('/*') && !source.includes('//') && !source.includes('#')) {
    return source
  }

  const lexState: LexState = { noRegexUntil: 0 }
  const chunks: string[] = []
  let chunkStart = 0
  let i = 0
  let atLineStart = true

  while (i < source.length) {
    const ch = source[i]

    if (ch === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
      const litEnd = advanceLiteral(source, i, { tripleQuotes: true, regexLiterals: false, templateLiterals: false })
      if (litEnd !== null) {
        atLineStart = false
        i = litEnd
        continue
      }
    }

    if (ch === '`') {
      atLineStart = false
      i = advanceTemplateLiteral(source, i, lexState)
      continue
    }

    if (ch === "'" || ch === '"') {
      const litEnd = advanceLiteral(source, i, { tripleQuotes: false, regexLiterals: false, templateLiterals: false })
      if (litEnd !== null) {
        atLineStart = false
        i = litEnd
        continue
      }
    }

    if (ch === '/') {
      const next = source[i + 1]
      if (next === '*') {
        if (i > chunkStart) chunks.push(source.slice(chunkStart, i))
        let nlCount = 0
        i += 2
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') nlCount++
          i++
        }
        if (i < source.length) i += 2
        chunks.push(nlCount > 0 ? `${'\n'.repeat(nlCount)} ` : ' ')
        chunkStart = i
        if (nlCount > 0) atLineStart = true
        continue
      }
      if (next === '/') {
        if (i === 0 || (source[i - 1] !== ':' && source[i - 1] !== '\\')) {
          if (i > chunkStart) chunks.push(source.slice(chunkStart, i))
          const nl = source.indexOf('\n', i + 2)
          i = nl === -1 ? source.length : nl
          chunks.push(' ')
          chunkStart = i
          continue
        }
        atLineStart = false
        i += 2
        continue
      }
      const litEnd = advanceLiteral(source, i, { tripleQuotes: false, regexLiterals: true, templateLiterals: false }, lexState)
      if (litEnd !== null) {
        atLineStart = false
        i = litEnd
        continue
      }
    }

    if (ch === '#' && atLineStart && source[i + 1] !== '(') {
      if (i > chunkStart) chunks.push(source.slice(chunkStart, i))
      const nl = source.indexOf('\n', i + 1)
      i = nl === -1 ? source.length : nl
      chunkStart = i
      continue
    }

    if (ch === '\n') {
      atLineStart = true
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      atLineStart = false
    }
    i++
  }

  if (chunks.length === 0) return source
  if (chunkStart < source.length) chunks.push(source.slice(chunkStart))
  return chunks.join('')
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
  opts?: LexOptions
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
  const authContext = stripUrlPathLiteralsForAuth(combinedContext).replace(NEGATED_AUTH_RE, '')
  const hasAuth = AUTH_RE.test(authContext)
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

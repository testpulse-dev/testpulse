import type { EndpointCoverage } from '../types.js'
import { classifyOutcome, normalizeHomogeneousStatusSet } from '../security/classify.js'
import { isJavaMethodDisabled, lineIndex, parseJava, stripComments, type JavaFile } from './java-model.js'

const TEST_OR_STEP_ANNOTATIONS = new Set([
  'Test', 'ParameterizedTest', 'RepeatedTest', 'TestFactory',
  'When', 'Then', 'Given', 'And', 'But'
])

const HTTP_STATUS_CONSTANTS: Record<string, number> = {
  SC_OK: 200,
  SC_CREATED: 201,
  SC_ACCEPTED: 202,
  SC_NO_CONTENT: 204,
  SC_BAD_REQUEST: 400,
  SC_UNAUTHORIZED: 401,
  SC_FORBIDDEN: 403,
  SC_NOT_FOUND: 404,
  SC_METHOD_NOT_ALLOWED: 405,
  SC_CONFLICT: 409,
  SC_UNPROCESSABLE_ENTITY: 422,
  SC_TOO_MANY_REQUESTS: 429,
  SC_INTERNAL_SERVER_ERROR: 500,
  SC_BAD_GATEWAY: 502,
  SC_SERVICE_UNAVAILABLE: 503
}

/**
 * Detect REST Assured usage while excluding Mockito BDDMockito.given(...) unit tests.
 */
export function looksLikeRestAssured(source: string): boolean {
  const clean = stripComments(source)
  if (/io\.restassured\.|\bRestAssured\./.test(clean)) return true
  if (/\bgiven\s*\(\s*\)[\s\S]{0,600}\.when\s*\(\s*\)[\s\S]{0,300}\.(?:get|post|put|patch|delete|head|request)\s*\(/.test(clean)) {
    return true
  }
  if (/\.then\s*\(\s*\)[\s\S]{0,300}\.statusCode\s*\(/.test(clean)) return true
  return false
}

interface JavaStatement {
  text: string
  offset: number
  end: number
}

const HTTP_VERBS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'request'] as const
const STATIC_IMPORT_RE = /\bimport\s+static\s+io\.restassured\.RestAssured\.(\*|get|post|put|patch|delete|head|request)\s*;/g
const STATIC_VERB_CALL_SOURCE = '(?<![.\\w$])(get|post|put|patch|delete|head|request)\\s*\\('
const MAX_BLOCK_HEADER_CHARS = 4000

function matchStaticVerbCalls(
  maskedStmt: string,
  staticVerbs: Set<string>
): Array<{ verb: string; index: number; openIdx: number }> {
  if (staticVerbs.size === 0) return []
  const re = new RegExp(STATIC_VERB_CALL_SOURCE, 'g')
  const matches: Array<{ verb: string; index: number; openIdx: number }> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(maskedStmt)) !== null) {
    if (!staticVerbs.has(m[1])) continue
    matches.push({ verb: m[1], index: m.index, openIdx: m.index + m[0].length - 1 })
  }
  return matches
}

function skipJavaString(text: string, i: number): number {
  const n = text.length
  const c = text[i]
  if (c === '"' && text.startsWith('"""', i)) {
    i += 3
    while (i < n && !text.startsWith('"""', i)) {
      if (text[i] === '\\' && i + 1 < n) { i += 2; continue }
      i++
    }
    return i < n ? i + 3 : n
  }
  if (c === '"' || c === "'") {
    i++
    while (i < n && text[i] !== c && text[i] !== '\n') {
      if (text[i] === '\\' && i + 1 < n) { i += 2; continue }
      i++
    }
    return i < n && text[i] === c ? i + 1 : i
  }
  return i
}

/** Single-pass map of matching `{}`, `()`, and `[]` offsets, skipping Java string and text-block contents. */
function buildDelimMap(text: string): Map<number, number> {
  const braces: number[] = []
  const parens: number[] = []
  const brackets: number[] = []
  const map = new Map<number, number>()
  for (let i = 0; i < text.length; ) {
    const c = text[i]
    if (c === '"' || c === "'") { i = skipJavaString(text, i); continue }
    if (c === '{') braces.push(i)
    else if (c === '}') { const o = braces.pop(); if (o !== undefined) map.set(o, i) }
    else if (c === '(') parens.push(i)
    else if (c === ')') { const o = parens.pop(); if (o !== undefined) map.set(o, i) }
    else if (c === '[') brackets.push(i)
    else if (c === ']') { const o = brackets.pop(); if (o !== undefined) map.set(o, i) }
    i++
  }
  return map
}

function isControlBlockHeader(text: string, start: number, end: number): boolean {
  if (end - start > MAX_BLOCK_HEADER_CHARS) return false
  const t = text.slice(start, end).trim()
  if (t === '') return true
  if (/^(?:try|finally|else|do)$/.test(t)) return true
  const kw = /^(?:else\s+if|if|try|catch|for|while|switch|synchronized)\s*\(/.exec(t)
  if (!kw || !t.endsWith(')')) return false
  const openParen = kw[0].length - 1
  const extracted = extractCallArgs(t, openParen)
  return extracted !== null && extracted.endIdx === t.length - 1
}

/**
 * Split a comment-blanked Java method body into leaf statements, recursing into control-flow blocks
 * (`try`, `catch`, `finally`, `if`, `else`, `for`, `while`, `do`, `switch`, `synchronized`) via index ranges
 * and a precomputed delimiter map so unclosed `{` never triggers rescanning.
 */
function splitStatements(
  rawBody: string,
  rangeStart = 0,
  rangeEnd = rawBody.length,
  delims: Map<number, number> = buildDelimMap(rawBody)
): JavaStatement[] {
  const out: JavaStatement[] = []
  let start = rangeStart
  let parenDepth = 0
  let i = rangeStart

  while (i < rangeEnd) {
    const c = rawBody[i]
    if (c === '"' || c === "'") {
      i = skipJavaString(rawBody, i)
      continue
    }
    if (c === '(' || c === '[') parenDepth++
    else if ((c === ')' || c === ']') && parenDepth > 0) parenDepth--
    else if (c === '{' && parenDepth === 0) {
      const closeIdx = delims.get(i)
      if (closeIdx !== undefined && closeIdx < rangeEnd) {
        if (isControlBlockHeader(rawBody, start, i)) {
          out.push(...splitStatements(rawBody, i + 1, closeIdx, delims))
          i = closeIdx + 1
          start = i
          continue
        }
        i = closeIdx + 1
        continue
      }
      // Unclosed `{`: skip in O(1) without rescanning the remainder of the method body.
    } else if (c === ';' && parenDepth === 0) {
      out.push({ text: rawBody.slice(start, i + 1), offset: start, end: i + 1 })
      start = i + 1
    }
    i++
  }
  if (start < rangeEnd) {
    const tail = rawBody.slice(start, rangeEnd)
    if (tail.trim()) out.push({ text: tail, offset: start, end: rangeEnd })
  }
  return out
}

/**
 * Extract comma-separated top-level arguments starting at the `(` index.
 * Uses a precomputed delimiter map so unclosed `(` resolves in O(1) and nested `()`/`[]`/`{}` jump in O(1).
 */
function extractCallArgs(
  text: string,
  openParenIdx: number,
  delims?: Map<number, number>,
  baseOffset = 0
): { args: string[]; endIdx: number } | null {
  if (text[openParenIdx] !== '(') return null
  const map = delims ?? buildDelimMap(text)
  const absClose = map.get(baseOffset + openParenIdx)
  if (absClose === undefined) return null
  const closeIdx = absClose - baseOffset
  if (closeIdx <= openParenIdx || closeIdx >= text.length || text[closeIdx] !== ')') return null

  const args: string[] = []
  let argStart = openParenIdx + 1
  let i = openParenIdx + 1

  while (i < closeIdx) {
    const c = text[i]
    if (c === '"' || c === "'") {
      i = skipJavaString(text, i)
      continue
    }
    if (c === '(' || c === '[' || c === '{') {
      const expectedClose = c === '(' ? ')' : c === '[' ? ']' : '}'
      const absJump = map.get(baseOffset + i)
      const relJump = absJump !== undefined ? absJump - baseOffset : -1
      if (relJump > i && relJump < closeIdx && text[relJump] === expectedClose) {
        i = relJump + 1
        continue
      }
    } else if (c === ',') {
      args.push(text.slice(argStart, i).trim())
      argStart = i + 1
    }
    i++
  }

  const last = text.slice(argStart, closeIdx).trim()
  if (last || args.length > 0) args.push(last)
  return { args, endIdx: closeIdx }
}

function unquoteJavaString(raw: string): string | null {
  const t = raw.trim()
  if (t.startsWith('"""') && t.endsWith('"""') && t.length >= 6) {
    return t.slice(3, -3)
  }
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/\\(["\\])/g, '$1')
  }
  return null
}

/** Split a Java `+` expression at top level (outside strings and parens). */
function splitPlusTerms(expr: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  let i = 0
  while (i < expr.length) {
    const c = expr[i]
    if (c === '"' || c === "'") {
      i = skipJavaString(expr, i)
      continue
    }
    if (c === '(') depth++
    else if (c === ')' && depth > 0) depth--
    else if (c === '+' && depth === 0) {
      parts.push(expr.slice(start, i).trim())
      start = i + 1
    }
    i++
  }
  parts.push(expr.slice(start).trim())
  return parts.filter(Boolean)
}

function normaliseJavaPathExpr(expr: string): string | null {
  const trimmed = expr.trim()
  if (!trimmed || trimmed.length > 2000) return null
  const literal = unquoteJavaString(trimmed)
  if (literal !== null) {
    return literal.replace(/\{[^}]+\}/g, ':id')
  }

  const terms = splitPlusTerms(trimmed)
  if (terms.length > 1) {
    let out = ''
    let sawString = false
    for (let i = 0; i < terms.length; i++) {
      const str = unquoteJavaString(terms[i])
      if (str !== null) {
        sawString = true
        out += str
      } else {
        // Leading reference followed by a path literal (`BASE_URL + "/users"`) is a base URL, not a `:id` segment
        const nextStr = i + 1 < terms.length ? unquoteJavaString(terms[i + 1]) : null
        if (i === 0 && nextStr && nextStr.startsWith('/')) continue
        out += ':id'
      }
    }
    if (sawString) return out.replace(/\{[^}]+\}/g, ':id')
  }

  return null
}

function extractBasePrefix(text: string): string {
  let uriPrefix = ''
  const uriMatch = /\.(?:baseUri|setBaseUri)\s*\(\s*"([^"]*)"\s*\)/.exec(text)
  if (uriMatch) {
    const withoutHost = uriMatch[1].replace(/^https?:\/\/[^/]+/i, '')
    if (withoutHost && withoutHost !== '/') uriPrefix = withoutHost.replace(/\/+$/, '')
  }

  let basePath = ''
  const pathMatch = /\.(?:basePath|setBasePath)\s*\(\s*"([^"]*)"\s*\)/.exec(text)
  if (pathMatch) {
    basePath = pathMatch[1].replace(/\/+$/, '')
    if (basePath && !basePath.startsWith('/')) basePath = '/' + basePath
  }

  return `${uriPrefix}${basePath}`
}

function combineBaseAndPath(prefix: string, rawPath: string): string {
  if (!prefix) return rawPath
  if (/^https?:\/\//i.test(rawPath)) return rawPath
  if (rawPath === prefix || rawPath.startsWith(`${prefix}/`)) return rawPath
  const clean = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  return `${prefix}${clean}`
}

function parseStatusCodesFromExpr(expr: string): number[] {
  const codes: number[] = []
  for (const m of expr.matchAll(/\b(\d{3})\b/g)) {
    const n = Number(m[1])
    if (n >= 100 && n <= 599) codes.push(n)
  }
  for (const m of expr.matchAll(/\b(SC_[A-Z_]{1,40})\b/g)) {
    const n = HTTP_STATUS_CONSTANTS[m[1]]
    if (n !== undefined) codes.push(n)
  }
  for (const m of expr.matchAll(/\b(?:HttpStatus\s*\.\s*)?([A-Z][A-Z_]{1,40})\s*\.\s*value\s*\(\s*\)/g)) {
    const n = HTTP_STATUS_CONSTANTS[`SC_${m[1]}`]
    if (n !== undefined) codes.push(n)
  }
  return codes
}

const NON_EXACT_MATCHER_RE = /\b(?:not|lessThan|lessThanOrEqualTo|greaterThan|greaterThanOrEqualTo|notNullValue|anything|nullValue)\s*\(/i

function extractStatusFromMatcherExpr(expr: string): number | null {
  if (NON_EXACT_MATCHER_RE.test(expr)) return null
  const codes = parseStatusCodesFromExpr(expr)
  if (codes.length === 1) return codes[0]
  return normalizeHomogeneousStatusSet(codes)
}

function extractStatusFromStatement(stmt: string, delims?: Map<number, number>, baseOffset = 0): number | null {
  // .statusCode(...)
  for (const m of stmt.matchAll(/\.statusCode\s*\(/g)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1
    const extracted = extractCallArgs(stmt, openIdx, delims, baseOffset)
    if (extracted && extracted.args.length > 0) {
      const s = extractStatusFromMatcherExpr(extracted.args.join(','))
      if (s !== null) return s
    }
  }
  return null
}

function extractVarStatusFromMethod(
  stmts: JavaStatement[],
  startIdx: number,
  varName: string,
  maskedBody?: string,
  delims?: Map<number, number>
): number | null {
  const escVar = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const reassignRe = new RegExp(`(?:^|[;\\s])${escVar}\\s*=\\s*(?!=)`)
  const thenRe = new RegExp(`\\b${escVar}\\s*\\.\\s*(?:then\\s*\\(\\s*\\)\\s*[\\s\\S]{0,200})?statusCode\\s*\\(`)
  const statusCallRe = new RegExp(`^${escVar}\\s*\\.\\s*(?:getStatusCode|statusCode)\\s*\\(\\s*\\)$`)
  const assertJRe = new RegExp(
    `\\bassertThat\\s*\\(\\s*${escVar}\\s*\\.\\s*(?:getStatusCode|statusCode)\\s*\\(\\s*\\)\\s*\\)\\s*\\.\\s*isEqualTo\\s*\\(`,
    'g'
  )

  for (let i = startIdx + 1; i < stmts.length; i++) {
    const s = stmts[i].text
    const masked = maskedBody ? maskedBody.slice(stmts[i].offset, stmts[i].end) : s
    const stmtOffset = stmts[i].offset
    if (reassignRe.test(masked)) break
    if (thenRe.test(masked)) {
      const status = extractStatusFromStatement(masked, delims, stmtOffset)
      if (status !== null) return status
    }
    for (const eqM of masked.matchAll(/\bassertEquals\s*\(/g)) {
      const openIdx = (eqM.index ?? 0) + eqM[0].length - 1
      const extracted = extractCallArgs(masked, openIdx, delims, stmtOffset)
      if (!extracted) continue
      const statusIdx = extracted.args.findIndex(arg => statusCallRe.test(arg))
      if (statusIdx === -1) continue
      for (let k = 0; k < extracted.args.length; k++) {
        if (k === statusIdx) continue
        const code = extractStatusFromMatcherExpr(extracted.args[k])
        if (code !== null) return code
      }
    }
    for (const atM of masked.matchAll(/\bassertThat\s*\(/g)) {
      const openIdx = (atM.index ?? 0) + atM[0].length - 1
      const extracted = extractCallArgs(masked, openIdx, delims, stmtOffset)
      if (!extracted) continue
      if (extracted.args.length === 2 && statusCallRe.test(extracted.args[0])) {
        const code = extractStatusFromMatcherExpr(extracted.args[1])
        if (code !== null) return code
      } else if (extracted.args.length === 3 && statusCallRe.test(extracted.args[1])) {
        const code = extractStatusFromMatcherExpr(extracted.args[2])
        if (code !== null) return code
      }
    }
    assertJRe.lastIndex = 0
    for (const ajM of masked.matchAll(assertJRe)) {
      const openIdx = (ajM.index ?? 0) + ajM[0].length - 1
      const extracted = extractCallArgs(masked, openIdx, delims, stmtOffset)
      if (!extracted || extracted.args.length === 0) continue
      const code = extractStatusFromMatcherExpr(extracted.args.join(','))
      if (code !== null) return code
    }
  }
  return null
}

/** Track `()`/`[]` depth separately from `{}` so calls inside control blocks keep depth 0. */
function parenDepthAtOffsets(text: string): Int32Array {
  const depths = new Int32Array(text.length)
  let depth = 0
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    if (c === '"' || c === "'") {
      const end = skipJavaString(text, i)
      while (i < end) { depths[i] = depth; i++ }
      continue
    }
    if (c === '(' || c === '[') {
      depths[i] = depth
      depth++
    } else if (c === ')' || c === ']') {
      if (depth > 0) depth--
      depths[i] = depth
    } else {
      depths[i] = depth
    }
    i++
  }
  return depths
}

function isRestAssuredReceiverBeforeDot(stmt: string, dotIndex: number, specVars: Set<string>): boolean {
  const before = stmt.slice(Math.max(0, dotIndex - 128), dotIndex).trimEnd()
  if (/\bRestAssured$/.test(before)) return true
  if (/\b(?:given|when|with)\s*\(\s*\)$/.test(before)) return true
  if (specVars.size > 0) {
    const ident = /(?<![.\w$])(\w+)$/.exec(before)
    if (ident && specVars.has(ident[1])) return true
  }
  return false
}

function extractStaticImportedVerbs(file: JavaFile): Set<string> {
  const verbs = new Set<string>()
  for (const m of file.noComments.matchAll(STATIC_IMPORT_RE)) {
    if (m[1] === '*') {
      for (const v of HTTP_VERBS) verbs.add(v)
    } else {
      verbs.add(m[1])
    }
  }
  return verbs
}

function findSpecVarReceiver(maskedStmt: string, specVars: Set<string>): string | null {
  if (specVars.size === 0) return null
  for (const m of maskedStmt.matchAll(/(?<![.\w$])(\w+)\s*\./g)) {
    if (specVars.has(m[1])) return m[1]
  }
  return null
}

function resolveSpecPrefix(stmt: string, specPrefixes: Map<string, string>, directSpecVar: string | null): string {
  if (specPrefixes.size === 0) return ''
  for (const m of stmt.matchAll(/(?:\.spec|\bgiven)\s*\(\s*(\w+)\s*\)/g)) {
    const p = specPrefixes.get(m[1])
    if (p) return p
  }
  if (directSpecVar) {
    return specPrefixes.get(directSpecVar) ?? ''
  }
  return ''
}

function extractRestCallFromStatement(
  stmt: string,
  maskedStmt: string,
  basePrefix: string,
  staticVerbs: Set<string>,
  specVars: Set<string>,
  delims?: Map<number, number>,
  baseOffset = 0
): { verb: string; path: string; matchOffset: number } | null {
  const staticMatches = matchStaticVerbCalls(maskedStmt, staticVerbs)
  const hasRestSignal =
    /\b(?:given|when|RestAssured|with)\b/.test(maskedStmt) ||
    /\.(?:get|post|put|patch|delete|head|request)\s*\(/.test(maskedStmt) ||
    staticMatches.length > 0
  if (!hasRestSignal) return null

  const prefix = extractBasePrefix(stmt) || basePrefix
  const depths = parenDepthAtOffsets(maskedStmt)

  // Locate top-level `.when()` offset if present so post-`.when()` calls take precedence
  let whenOffset = -1
  for (const wm of maskedStmt.matchAll(/\.\s*when\s*\(\s*\)/g)) {
    if (depths[wm.index ?? 0] === 0) {
      whenOffset = wm.index ?? -1
      break
    }
  }

  interface CandidateCall {
    verb: string
    path: string
    matchOffset: number
    depth: number
    explicitRestReceiver: boolean
  }

  const candidates: CandidateCall[] = []
  const pushCandidate = (methodName: string, matchOffset: number, openIdx: number, explicitRestReceiver: boolean) => {
    const depth = depths[matchOffset] ?? 0
    if (depth > 0 && !explicitRestReceiver) return
    const extracted = extractCallArgs(stmt, openIdx, delims, baseOffset)
    if (!extracted) return

    let verb = methodName.toUpperCase()
    let pathExpr: string | undefined

    if (methodName === 'request') {
      if (extracted.args.length >= 2) {
        const arg0 = extracted.args[0]
        const enumM = /(?:Method\s*\.\s*)?(GET|POST|PUT|PATCH|DELETE|HEAD)\b/i.exec(arg0)
        const strVerb = unquoteJavaString(arg0)
        const resolvedVerb = strVerb?.toUpperCase() ?? enumM?.[1].toUpperCase()
        if (!resolvedVerb) return
        verb = resolvedVerb
        pathExpr = extracted.args[1]
      } else {
        return
      }
    } else {
      pathExpr = extracted.args[0]
    }

    let path: string | null = null
    if (pathExpr) {
      path = normaliseJavaPathExpr(pathExpr)
    } else if (prefix) {
      path = prefix
    }

    if (path !== null) {
      candidates.push({
        verb,
        path: combineBaseAndPath(prefix, path),
        matchOffset,
        depth,
        explicitRestReceiver
      })
    }
  }

  const verbRe = /\.\s*(get|post|put|patch|delete|head|request)\s*\(/g
  let m: RegExpExecArray | null
  while ((m = verbRe.exec(maskedStmt)) !== null) {
    pushCandidate(m[1], m.index, m.index + m[0].length - 1, isRestAssuredReceiverBeforeDot(maskedStmt, m.index, specVars))
  }

  for (const sm of staticMatches) {
    pushCandidate(sm.verb, sm.index, sm.openIdx, true)
  }

  if (candidates.length === 0) return null

  const topLevel = candidates.filter(c => c.depth === 0)
  if (whenOffset !== -1) {
    const afterWhen = topLevel.find(c => c.matchOffset > whenOffset)
    if (afterWhen) return { verb: afterWhen.verb, path: afterWhen.path, matchOffset: afterWhen.matchOffset }
  }
  if (topLevel.length > 0) {
    const first = topLevel[0]
    return { verb: first.verb, path: first.path, matchOffset: first.matchOffset }
  }

  // Fallback for nested calls such as `assertEquals(200, RestAssured.get("/users").statusCode());`
  const explicit = candidates.find(c => c.explicitRestReceiver)
  if (explicit) return { verb: explicit.verb, path: explicit.path, matchOffset: explicit.matchOffset }

  return null
}

const AUTH_DSL_RE = /\.auth\s*\(\s*\)\s*\.\s*(?:oauth2|basic|digest|preemptive)\s*\(/

function restAuthMarker(maskedStmt: string): string {
  return AUTH_DSL_RE.test(maskedStmt) ? '\nAuthorization' : ''
}

function extractFileLevelContext(file: JavaFile): {
  basePrefix: string
  specVars: Set<string>
  specPrefixes: Map<string, string>
  specSetupTexts: Map<string, string>
} {
  let uriPrefix = ''
  const uriAssign = /\bRestAssured\s*\.\s*baseURI\s*=\s*"([^"]*)"/.exec(file.noComments)
  if (uriAssign) {
    const withoutHost = uriAssign[1].replace(/^https?:\/\/[^/]+/i, '')
    if (withoutHost && withoutHost !== '/') uriPrefix = withoutHost.replace(/\/+$/, '')
  }

  let basePath = ''
  const pathAssign = /\bRestAssured\s*\.\s*basePath\s*=\s*"([^"]*)"/.exec(file.noComments)
  if (pathAssign) {
    basePath = pathAssign[1].replace(/\/+$/, '')
    if (basePath && !basePath.startsWith('/')) basePath = '/' + basePath
  }

  // Class-level RequestSpecification fields (brace depth 1 only so method locals never bleed across tests).
  const specVars = new Set<string>()
  const specPrefixes = new Map<string, string>()
  const specSetupTexts = new Map<string, string>()
  const masked = file.masked
  let depth = 0
  let fieldStart = 0
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]
    if (ch === '{') {
      depth++
      if (depth === 1) fieldStart = i + 1
    } else if (ch === '}') {
      if (depth > 0) depth--
      if (depth === 1) fieldStart = i + 1
    } else if (ch === ';' && depth === 1) {
      const maskedField = masked.slice(fieldStart, i + 1)
      const decl = /\bRequestSpecification\s+(\w+)\s*(?:=|;)/.exec(maskedField)
      if (decl) {
        const rawField = file.noComments.slice(fieldStart, i + 1)
        specVars.add(decl[1])
        const p = extractBasePrefix(rawField)
        if (p) specPrefixes.set(decl[1], p)
        if (maskedField.includes('=')) specSetupTexts.set(decl[1], `${rawField}${restAuthMarker(maskedField)}`)
      }
      fieldStart = i + 1
    }
  }

  let setupPrefix = ''
  for (const m of file.methods) {
    if (!m.annotations.some(a => /^(?:Before|BeforeEach|BeforeAll|BeforeClass)$/.test(a))) continue
    const rawBody = m.rawBody ?? m.body
    const maskedBody = m.body.length === rawBody.length ? m.body : rawBody
    const delims = buildDelimMap(rawBody)
    for (const stmt of splitStatements(rawBody, 0, rawBody.length, delims)) {
      const maskedStmt = maskedBody.slice(stmt.offset, stmt.end)
      const stmtPrefix = extractBasePrefix(stmt.text)
      const fieldAssign = /^\s*(?:this\s*\.\s*)?(\w+)\s*=(?!=)/.exec(maskedStmt)
      if (fieldAssign && specVars.has(fieldAssign[1])) {
        if (stmtPrefix) specPrefixes.set(fieldAssign[1], stmtPrefix)
        specSetupTexts.set(fieldAssign[1], `${stmt.text}${restAuthMarker(maskedStmt)}`)
      } else if (stmtPrefix && !uriPrefix && !basePath && !setupPrefix) {
        setupPrefix = stmtPrefix
      }
    }
  }

  return {
    basePrefix: `${uriPrefix}${basePath}` || setupPrefix,
    specVars,
    specPrefixes,
    specSetupTexts
  }
}

const DIRECT_VERB_OR_THEN_RE = /\.\s*(?:get|post|put|patch|delete|head|request|then)\s*\(/
const LOCAL_ASSIGN_VAR_RE = /^\s*(?:final\s+)?(?:[\w.$<>[\],\s]{1,80}\s+)?(\w+)\s*=(?!=)/

function extractJavaAssignedVar(maskedStmt: string): string | null {
  const m = LOCAL_ASSIGN_VAR_RE.exec(maskedStmt)
  if (!m) return null
  const name = m[1]
  if (name === 'return' || name === 'throw' || name === 'assert') return null
  return name
}

function buildIsolatedRestContext(
  stmtText: string,
  maskedStmt: string,
  authMarker: string,
  setupByVar: ReadonlyMap<string, { raw: string; masked: string }>
): string {
  const chunks = [`${stmtText}${authMarker}`]
  const queue: string[] = []
  for (const m of maskedStmt.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) queue.push(m[1])
  const visited = new Set<string>()
  let expansions = 0
  while (queue.length > 0 && expansions < 12) {
    const name = queue.shift()
    if (!name || visited.has(name)) continue
    visited.add(name)
    const entry = setupByVar.get(name)
    if (!entry) continue
    expansions++
    chunks.push(entry.raw)
    for (const m of entry.masked.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      if (!visited.has(m[1])) queue.push(m[1])
    }
  }
  return chunks.join('\n')
}

/** Extract REST Assured HTTP calls and expected status outcomes from a Java test file. */
export function extractRestAssuredEndpoints(source: string, filePath: string, parsed?: JavaFile): EndpointCoverage[] {
  const file = parsed ?? parseJava(source)
  const out: EndpointCoverage[] = []
  const fileCtx = extractFileLevelContext(file)
  const staticVerbs = extractStaticImportedVerbs(file)

  for (const m of file.methods) {
    const isTestOrStep = m.annotations.some(a => TEST_OR_STEP_ANNOTATIONS.has(a))
    if (!isTestOrStep || isJavaMethodDisabled(m)) continue

    const rawBody = m.rawBody ?? m.body
    const maskedBody = m.body.length === rawBody.length ? m.body : rawBody
    const delims = buildDelimMap(rawBody)
    const stmts = splitStatements(rawBody, 0, rawBody.length, delims)
    const lineAtBody = lineIndex(rawBody)
    const specVars = new Set<string>(fileCtx.specVars)
    const specPrefixes = new Map<string, string>(fileCtx.specPrefixes)
    const setupByVar = new Map<string, { raw: string; masked: string }>()
    for (const [k, raw] of fileCtx.specSetupTexts) {
      setupByVar.set(k, { raw, masked: raw })
    }

    interface MethodCallEntry {
      stmt: JavaStatement
      maskedStmt: string
      authMarker: string
      call: { verb: string; path: string; matchOffset: number }
      status: number | null
      setupSnapshot: Map<string, { raw: string; masked: string }>
    }

    const methodCalls: MethodCallEntry[] = []

    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]
      const maskedStmt = maskedBody.slice(stmt.offset, stmt.end)
      const stmtBasePrefix = extractBasePrefix(stmt.text)
      const explicitSpec = /\bRequestSpecification\s+(\w+)\s*(?:=|;)/.exec(maskedStmt)
      const varSpec = !explicitSpec && !DIRECT_VERB_OR_THEN_RE.test(maskedStmt)
        ? /\bvar\s+(\w+)\s*=\s*(?:(?:RestAssured\s*\.\s*)?(?:given|with)\s*\(|new\s+RequestSpecBuilder\b)/.exec(maskedStmt)
        : null
      const specName = explicitSpec?.[1] ?? varSpec?.[1]
      if (specName) {
        specVars.add(specName)
        if (stmtBasePrefix) specPrefixes.set(specName, stmtBasePrefix)
        else specPrefixes.delete(specName)
      } else {
        const reassignSpec = /^\s*(\w+)\s*=(?!=)/.exec(maskedStmt)
        if (reassignSpec && specVars.has(reassignSpec[1]) && !DIRECT_VERB_OR_THEN_RE.test(maskedStmt)) {
          if (stmtBasePrefix) specPrefixes.set(reassignSpec[1], stmtBasePrefix)
          else specPrefixes.delete(reassignSpec[1])
        }
      }

      const directSpecVar = findSpecVarReceiver(maskedStmt, specVars)
      const hasChainCue =
        /\b(?:given|when|RestAssured)\s*(?:\(|\.)/.test(maskedStmt) ||
        (/\.then\s*\(\s*\)/.test(maskedStmt) && /\.statusCode\s*\(/.test(maskedStmt)) ||
        directSpecVar !== null ||
        matchStaticVerbCalls(maskedStmt, staticVerbs).length > 0

      let call: { verb: string; path: string; matchOffset: number } | null = null
      if (hasChainCue) {
        const scopedPrefix = stmtBasePrefix || resolveSpecPrefix(maskedStmt, specPrefixes, directSpecVar) || fileCtx.basePrefix
        call = extractRestCallFromStatement(stmt.text, maskedStmt, scopedPrefix, staticVerbs, specVars, delims, stmt.offset)
      }

      const authMarker = restAuthMarker(maskedStmt)
      if (!call) {
        const assignedVar = extractJavaAssignedVar(maskedStmt)
        if (assignedVar) {
          setupByVar.set(assignedVar, { raw: `${stmt.text}${authMarker}`, masked: maskedStmt })
        }
        continue
      }

      let status = extractStatusFromStatement(maskedStmt, delims, stmt.offset)
      if (status === null) {
        const assignM = /(?:Response|ValidatableResponse|var)\s+(\w+)\s*=|^\s*(\w+)\s*=/.exec(maskedStmt)
        const varName = assignM?.[1] ?? assignM?.[2]
        if (varName) {
          status = extractVarStatusFromMethod(stmts, i, varName, maskedBody, delims)
        }
      }

      methodCalls.push({
        stmt,
        maskedStmt,
        authMarker,
        call,
        status,
        setupSnapshot: new Map(setupByVar)
      })
    }

    const multiCall = methodCalls.length > 1
    for (const entry of methodCalls) {
      const contextText = multiCall
        ? buildIsolatedRestContext(entry.stmt.text, entry.maskedStmt, entry.authMarker, entry.setupSnapshot)
        : `${entry.stmt.text}${entry.authMarker}\n${rawBody}`
      const kinds = classifyOutcome({
        status: entry.status,
        scenarioName: m.name,
        contextText
      })

      const absOffset = entry.stmt.offset + entry.call.matchOffset
      const line = m.bodyLine + lineAtBody(absOffset) - 1

      out.push({
        verb: entry.call.verb,
        path: entry.call.path,
        file: filePath,
        line,
        scenarioName: m.name,
        via: 'direct',
        kinds,
        status: entry.status
      })
    }
  }

  return out
}

import type { EndpointCoverage } from '../types.js'
import { classifyOutcome } from '../security/classify.js'
import { lineOf, parseJava, stripComments, type JavaFile } from './java-model.js'

const TEST_OR_STEP_ANNOTATIONS = new Set([
  'Test', 'ParameterizedTest', 'RepeatedTest', 'TestFactory',
  'When', 'Then', 'Given'
])
const SKIPPED = /@(?:Disabled|Ignore)\b|enabled\s*=\s*false/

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
}

/** Split a comment-blanked Java method body into semicolon-terminated statements, respecting strings and parens. */
function splitStatements(rawBody: string): JavaStatement[] {
  const out: JavaStatement[] = []
  let start = 0
  let parenDepth = 0
  let braceDepth = 0
  let i = 0
  const n = rawBody.length

  while (i < n) {
    const c = rawBody[i]
    if (c === '"' && rawBody.startsWith('"""', i)) {
      i += 3
      while (i < n && !rawBody.startsWith('"""', i)) i++
      if (i < n) i += 3
      continue
    }
    if (c === '"' || c === "'") {
      const q = c
      i++
      while (i < n && rawBody[i] !== q && rawBody[i] !== '\n') {
        if (rawBody[i] === '\\' && i + 1 < n) { i += 2; continue }
        i++
      }
      if (i < n && rawBody[i] === q) i++
      continue
    }
    if (c === '(') parenDepth++
    else if (c === ')' && parenDepth > 0) parenDepth--
    else if (c === '{') braceDepth++
    else if (c === '}' && braceDepth > 0) braceDepth--
    else if (c === ';' && parenDepth === 0 && braceDepth === 0) {
      out.push({ text: rawBody.slice(start, i + 1), offset: start })
      start = i + 1
    }
    i++
  }
  if (start < n) {
    const tail = rawBody.slice(start)
    if (tail.trim()) out.push({ text: tail, offset: start })
  }
  return out
}

/** Extract comma-separated top-level arguments starting at the `(` index. */
function extractCallArgs(text: string, openParenIdx: number): { args: string[]; endIdx: number } | null {
  if (text[openParenIdx] !== '(') return null
  const args: string[] = []
  let depth = 0
  let argStart = openParenIdx + 1
  let i = openParenIdx

  while (i < text.length) {
    const c = text[i]
    if (c === '"' && text.startsWith('"""', i)) {
      i += 3
      while (i < text.length && !text.startsWith('"""', i)) i++
      if (i < text.length) i += 3
      continue
    }
    if (c === '"' || c === "'") {
      const q = c
      i++
      while (i < text.length && text[i] !== q && text[i] !== '\n') {
        if (text[i] === '\\' && i + 1 < text.length) { i += 2; continue }
        i++
      }
      if (i < text.length && text[i] === q) i++
      continue
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++
    } else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0 && c === ')') {
        const last = text.slice(argStart, i).trim()
        if (last || args.length > 0) args.push(last)
        return { args, endIdx: i }
      }
    } else if (c === ',' && depth === 1) {
      args.push(text.slice(argStart, i).trim())
      argStart = i + 1
    }
    i++
  }
  return null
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
      const q = c
      i++
      while (i < expr.length && expr[i] !== q) {
        if (expr[i] === '\\' && i + 1 < expr.length) { i += 2; continue }
        i++
      }
      if (i < expr.length) i++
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
  if (!trimmed) return null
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
  const uriMatch = /\.baseUri\s*\(\s*"([^"]*)"\s*\)/.exec(text)
  if (uriMatch) {
    const withoutHost = uriMatch[1].replace(/^https?:\/\/[^/]+/i, '')
    if (withoutHost && withoutHost !== '/') uriPrefix = withoutHost.replace(/\/+$/, '')
  }

  let basePath = ''
  const pathMatch = /\.basePath\s*\(\s*"([^"]*)"\s*\)/.exec(text)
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
  for (const m of expr.matchAll(/\b(SC_[A-Z_]+)\b/g)) {
    const n = HTTP_STATUS_CONSTANTS[m[1]]
    if (n !== undefined) codes.push(n)
  }
  return codes
}

function pickStatusFromCodes(codes: number[]): number | null {
  if (codes.length === 0) return null
  if (codes.length === 1) return codes[0]
  const all2xx = codes.every(c => c >= 200 && c < 300)
  const allErr = codes.every(c => c >= 400 && c < 600)
  if (all2xx || allErr) return codes[0]
  return null
}

function extractStatusFromStatement(stmt: string): number | null {
  // .statusCode(...)
  for (const m of stmt.matchAll(/\.statusCode\s*\(/g)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1
    const extracted = extractCallArgs(stmt, openIdx)
    if (extracted && extracted.args.length > 0) {
      const s = pickStatusFromCodes(parseStatusCodesFromExpr(extracted.args.join(',')))
      if (s !== null) return s
    }
  }
  return null
}

function extractVarStatusFromMethod(stmts: JavaStatement[], startIdx: number, varName: string): number | null {
  const escVar = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const thenRe = new RegExp(`\\b${escVar}\\s*\\.\\s*(?:then\\s*\\(\\s*\\)\\s*[\\s\\S]{0,200})?statusCode\\s*\\(`)
  const assertEqualsRe = new RegExp(`\\bassertEquals\\s*\\(\\s*([^,]+)\\s*,\\s*${escVar}\\s*\\.\\s*(?:getStatusCode|statusCode)\\s*\\(\\s*\\)`)
  const assertThatHamcrestRe = new RegExp(`\\bassertThat\\s*\\(\\s*${escVar}\\s*\\.\\s*(?:getStatusCode|statusCode)\\s*\\(\\s*\\)\\s*,\\s*([^;]+)\\)`)
  const assertJRe = new RegExp(`\\bassertThat\\s*\\(\\s*${escVar}\\s*\\.\\s*(?:getStatusCode|statusCode)\\s*\\(\\s*\\)\\s*\\)\\s*\\.\\s*isEqualTo\\s*\\(\\s*([^)]+)\\)`)

  for (let i = startIdx + 1; i < stmts.length; i++) {
    const s = stmts[i].text
    if (thenRe.test(s)) {
      const status = extractStatusFromStatement(s)
      if (status !== null) return status
    }
    const eqM = assertEqualsRe.exec(s)
    if (eqM) {
      const code = pickStatusFromCodes(parseStatusCodesFromExpr(eqM[1]))
      if (code !== null) return code
    }
    const hamM = assertThatHamcrestRe.exec(s)
    if (hamM) {
      const code = pickStatusFromCodes(parseStatusCodesFromExpr(hamM[1]))
      if (code !== null) return code
    }
    const ajM = assertJRe.exec(s)
    if (ajM) {
      const code = pickStatusFromCodes(parseStatusCodesFromExpr(ajM[1]))
      if (code !== null) return code
    }
  }
  return null
}

function parenDepthAtOffsets(text: string): Int32Array {
  const depths = new Int32Array(text.length)
  let depth = 0
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    if (c === '"' && text.startsWith('"""', i)) {
      for (let k = 0; k < 3 && i < n; k++, i++) depths[i] = depth
      while (i < n && !text.startsWith('"""', i)) { depths[i] = depth; i++ }
      for (let k = 0; k < 3 && i < n; k++, i++) depths[i] = depth
      continue
    }
    if (c === '"' || c === "'") {
      const q = c
      depths[i] = depth
      i++
      while (i < n && text[i] !== q && text[i] !== '\n') {
        if (text[i] === '\\' && i + 1 < n) {
          depths[i] = depth
          depths[i + 1] = depth
          i += 2
          continue
        }
        depths[i] = depth
        i++
      }
      if (i < n && text[i] === q) { depths[i] = depth; i++ }
      continue
    }
    if (c === '(' || c === '[' || c === '{') {
      depths[i] = depth
      depth++
    } else if (c === ')' || c === ']' || c === '}') {
      if (depth > 0) depth--
      depths[i] = depth
    } else {
      depths[i] = depth
    }
    i++
  }
  return depths
}

function isRestAssuredReceiverBeforeDot(stmt: string, dotIndex: number): boolean {
  const before = stmt.slice(0, dotIndex).trimEnd()
  if (/\bRestAssured$/.test(before)) return true
  if (/\b(?:given|when|with)\s*\(\s*\)$/.test(before)) return true
  return false
}

function extractRestCallFromStatement(
  stmt: string,
  methodBasePrefix: string
): { verb: string; path: string; matchOffset: number } | null {
  // Check whether statement looks like a REST Assured call
  const hasRestSignal =
    /\b(?:given|when|RestAssured|with)\b/.test(stmt) ||
    /\.(?:get|post|put|patch|delete|head|request)\s*\(/.test(stmt)
  if (!hasRestSignal) return null

  const prefix = extractBasePrefix(stmt) || methodBasePrefix
  const depths = parenDepthAtOffsets(stmt)

  // Locate top-level `.when()` offset if present so post-`.when()` calls take precedence
  let whenOffset = -1
  for (const wm of stmt.matchAll(/\.\s*when\s*\(\s*\)/g)) {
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
  const verbRe = /\.\s*(get|post|put|patch|delete|head|request)\s*\(/g
  let m: RegExpExecArray | null
  while ((m = verbRe.exec(stmt)) !== null) {
    const methodName = m[1]
    const depth = depths[m.index] ?? 0
    const openIdx = m.index + m[0].length - 1
    const extracted = extractCallArgs(stmt, openIdx)
    if (!extracted) continue

    let verb = methodName.toUpperCase()
    let pathExpr: string | undefined

    if (methodName === 'request') {
      if (extracted.args.length >= 2) {
        const arg0 = extracted.args[0]
        const enumM = /(?:Method\s*\.\s*)?(GET|POST|PUT|PATCH|DELETE|HEAD)\b/i.exec(arg0)
        const strVerb = unquoteJavaString(arg0)
        const resolvedVerb = strVerb?.toUpperCase() ?? enumM?.[1].toUpperCase()
        if (!resolvedVerb) continue
        verb = resolvedVerb
        pathExpr = extracted.args[1]
      } else {
        continue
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
        matchOffset: m.index,
        depth,
        explicitRestReceiver: isRestAssuredReceiverBeforeDot(stmt, m.index)
      })
    }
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

function extractFileLevelBasePrefix(file: JavaFile): string {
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

  if (!uriPrefix && !basePath) {
    for (const m of file.methods) {
      if (m.annotations.some(a => /^(?:Before|BeforeEach|BeforeAll|BeforeClass)$/.test(a))) {
        const setupPrefix = extractBasePrefix(m.rawBody ?? m.body)
        if (setupPrefix) return setupPrefix
      }
    }
  }

  return `${uriPrefix}${basePath}`
}

/** Extract REST Assured HTTP calls and expected status outcomes from a Java test file. */
export function extractRestAssuredEndpoints(source: string, filePath: string, parsed?: JavaFile): EndpointCoverage[] {
  const file = parsed ?? parseJava(source)
  const out: EndpointCoverage[] = []
  const fileBasePrefix = extractFileLevelBasePrefix(file)

  for (const m of file.methods) {
    const isTestOrStep = m.annotations.some(a => TEST_OR_STEP_ANNOTATIONS.has(a))
    if (!isTestOrStep || SKIPPED.test(m.annotationText)) continue

    const rawBody = m.rawBody ?? m.body
    const stmts = splitStatements(rawBody)
    const methodPrefix = extractBasePrefix(rawBody) || fileBasePrefix

    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]
      // Require an explicit REST Assured chain cue in the statement or file
      const hasChainCue =
        /\b(?:given|when|RestAssured)\s*(?:\(|\.)/.test(stmt.text) ||
        (/\.then\s*\(\s*\)/.test(stmt.text) && /\.statusCode\s*\(/.test(stmt.text))
      if (!hasChainCue) continue

      const call = extractRestCallFromStatement(stmt.text, methodPrefix)
      if (!call) continue

      let status = extractStatusFromStatement(stmt.text)
      if (status === null) {
        const assignM = /(?:Response|ValidatableResponse|var)\s+(\w+)\s*=|^\s*(\w+)\s*=/.exec(stmt.text)
        const varName = assignM?.[1] ?? assignM?.[2]
        if (varName) {
          status = extractVarStatusFromMethod(stmts, i, varName)
        }
      }

      const authMarker = /\.auth\s*\(\s*\)\s*\.\s*(?:oauth2|basic|digest|preemptive)\s*\(/.test(stmt.text)
        ? '\nAuthorization'
        : ''
      const contextText = `${stmt.text}${authMarker}\n${rawBody}`
      const kinds = classifyOutcome({
        status,
        scenarioName: m.name,
        contextText
      })

      const absOffset = stmt.offset + call.matchOffset
      const line = m.bodyLine + lineOf(rawBody, absOffset) - 1

      out.push({
        verb: call.verb,
        path: call.path,
        file: filePath,
        line,
        scenarioName: m.name,
        via: 'direct',
        kinds,
        status
      })
    }
  }

  return out
}

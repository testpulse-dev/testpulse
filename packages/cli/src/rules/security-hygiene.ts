import type { Issue } from '../types.js'
import { PROVIDER_SECRET_PATTERNS, redactSecrets } from '../utils/redact.js'

export { redactSecrets }

export interface HygieneOptions {
  productionDomains?: string[]
}

type LineRule = (
  line: string,
  lineNo: number,
  opts: HygieneOptions,
  ctx?: { lines: readonly string[]; lineIndex: number }
) => Issue[]

/** Reveal at most a 4-char prefix for structured provider keys; arbitrary passwords/secrets are always fully masked. */
function mask(value: string, revealPrefix = false): string {
  if (!revealPrefix || value.length < 20) return `**** (${value.length} chars)`
  return `${value.slice(0, 4)}… (${value.length} chars)`
}

const KARATE_STEP = /^\*\s+(print|url|def|set|call|callonce|match|path|header|headers|param|params|request|configure|text|json|xml|form|multipart|method|status|assert|eval|karate|cookie|cookies|string|yaml|csv|bytes|table|copy|remove|replace|retry|soap)\b/i
/** Comment / license-header lines. A leading `*` is a comment body unless it is a Karate step. */
export function isCommentLine(trimmed: string): boolean {
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('#')) return true
  return trimmed.startsWith('*') && !KARATE_STEP.test(trimmed)
}

/**
 * Strip `/* ... *\/` block comments from a single line while tracking multi-line comment state.
 * Quotes (`'`, `"`, `` ` ``) are respected on-line so string literals like `'https://a/*b'` do not
 * open a block comment, and `//` outside strings/URLs stops scanning for `/*` on the remainder of the line.
 */
export function stripBlockCommentsFromLine(line: string, inBlockComment: boolean): { code: string; inBlockComment: boolean } {
  let out = ''
  let inBlock = inBlockComment
  let quote: "'" | '"' | '`' | null = null
  let i = 0

  while (i < line.length) {
    if (inBlock) {
      const end = line.indexOf('*/', i)
      if (end === -1) return { code: out, inBlockComment: true }
      inBlock = false
      out += ' '
      i = end + 2
      continue
    }
    const ch = line[i]
    if (quote !== null) {
      out += ch
      if (ch === '\\' && i + 1 < line.length) {
        out += line[i + 1]
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === '/' && line[i + 1] === '/' && (i === 0 || (line[i - 1] !== ':' && line[i - 1] !== '\\'))) {
      out += line.slice(i)
      break
    }
    if (ch === '/' && line[i + 1] === '*') {
      inBlock = true
      out += ' '
      i += 2
      continue
    }
    out += ch
    i++
  }

  return { code: out, inBlockComment: inBlock }
}

// ── hardcoded-secret ────────────────────────────────────────────────────────

const PEM_BEGIN_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/
const PEM_END_RE = /-----END[^-\r\n]*PRIVATE KEY-----/
const PEM_STUB_MARKER = /(?:^|[^A-Za-z0-9+/=])(?:stub|test|mock|dummy|fake|placeholder|example)(?:[^A-Za-z0-9+/=]|$)/i

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  ...PROVIDER_SECRET_PATTERNS,
  { name: 'private key block', re: PEM_BEGIN_RE },
]

function isStubPemBody(body: string): boolean {
  const cleaned = body.replace(/\\n|\\r/g, '')
  if (PEM_STUB_MARKER.test(cleaned)) return true
  const b64Chars = cleaned.replace(/[^A-Za-z0-9+/=]/g, '')
  return b64Chars.length < 60
}

function isStubPemAtLine(line: string, lineIdx: number, allLines?: readonly string[]): boolean {
  const begin = PEM_BEGIN_RE.exec(line)
  if (!begin) return false
  const afterBegin = line.slice(begin.index + begin[0].length)
  const sameLineEnd = PEM_END_RE.exec(afterBegin)
  if (sameLineEnd) return isStubPemBody(afterBegin.slice(0, sameLineEnd.index))
  if (!allLines) return false
  let body = afterBegin
  const limit = Math.min(allLines.length, lineIdx + 100)
  for (let j = lineIdx + 1; j < limit; j++) {
    const nextLine = allLines[j]
    if (PEM_BEGIN_RE.test(nextLine)) return false
    const endMatch = PEM_END_RE.exec(nextLine)
    if (endMatch) {
      body += '\n' + nextLine.slice(0, endMatch.index)
      return isStubPemBody(body)
    }
    body += '\n' + nextLine
    if (body.length > 8192) return false
  }
  return false
}

// the key may be quoted (JSON) and the declaration typed (`const password: string = '…'`)
const PASSWORD_ASSIGN = /\b(password|passwd|pwd|secret|client_secret|api[_-]?key|auth[_-]?token)\b["']?\s{0,5}(?::\s{0,5}string\s{0,5})?[:=]\s*(['"])([^'"\s]{8,})\2/i
/** `Basic <base64 of user:password>` */
const BASIC_CREDENTIAL = /\bBasic\s+([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])/g
/** Obvious stand-ins: a value that says it is fake, or a trivial sequence, is not a leaked credential. */
const FAKE_WORD = /fake|dummy|mock|sample|example|placeholder|invalid|not[-_ ]?real|testing|\btest/i
const TRIVIAL_VALUE = /^(?:0?1234567890?|0123456789|(\d)\1+|abcdefgh\w*|qwerty\w*|asdf\w*)$/i
/** Common password-policy dummy test fixtures (e.g. `P@ssw0rd123!`, `Str0ngP@ss99!`, `Admin@2026!`, `Test@1234!`). */
const DUMMY_POLICY_PASSWORD = /(?:p[@a4]ssw[0o]rd|str[0o]ngp[@a4]ss)|^(?:admin|test|user|demo|guest|welcome|qwerty)[@!#$%._-]?\d{2,6}[!@#$%*?]?$/i
const PLACEHOLDER_PARTS = new Set([
  'password', 'passwd', 'pwd', 'pass', 'secret', 'token', 'key', 'hash', 'hashed',
  'unused', 'used', 'none', 'null', 'empty', 'old', 'new', 'fake', 'dummy',
  'foo', 'bar', 'baz', 'qux', 'your', 'my', 'some', 'any', 'value', 'string',
  'example', 'demo', 'changeme', 'placeholder', 'sample', 'mock'
])
const PLACEHOLDER_PAIR_IDENTITIES = new Set(['demo', 'test', 'user', 'admin', 'root', 'guest', 'example', 'sample', 'foo', 'bar'])
function isPlaceholderValue(value: string): boolean {
  return FAKE_WORD.test(value) || TRIVIAL_VALUE.test(value) || DUMMY_POLICY_PASSWORD.test(value) || value.split(/[-_ .]/).some(part => PLACEHOLDER_PARTS.has(part.toLowerCase()))
}
const PLACEHOLDER = /^(\$\{|#\(|<|\{\{|process\.env|changeme|password|secret|example|xxx|\*{3,}|test|dummy|placeholder)/i

/** True when a credential literal (raw token, API key, Bearer token, or `Basic <base64>`) is an obvious test placeholder. */
export function isPlaceholderCredential(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  const basicMatch = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(trimmed)
  if (basicMatch) {
    const decoded = decodeBase64Utf8(basicMatch[1])
    const colon = decoded.indexOf(':')
    if (colon >= 0) {
      const user = decoded.slice(0, colon)
      const pass = decoded.slice(colon + 1)
      if (FAKE_WORD.test(decoded) || PLACEHOLDER.test(pass) || isPlaceholderValue(pass)) return true
      if (user.toLowerCase() === pass.toLowerCase() && PLACEHOLDER_PAIR_IDENTITIES.has(user.toLowerCase())) return true
      return false
    }
    return FAKE_WORD.test(decoded) || PLACEHOLDER.test(basicMatch[1]) || isPlaceholderValue(basicMatch[1])
  }
  const raw = trimmed.replace(/^Bearer\s+/i, '')
  return PLACEHOLDER.test(raw) || isPlaceholderValue(raw)
}

function shannon(s: string): number {
  const freq = new Map<string, number>()
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1)
  let h = 0
  for (const n of freq.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

const B64_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function decodeBase64Utf8(b64: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(b64, 'base64').toString('utf-8')
  }
  if (typeof atob === 'function' && typeof TextDecoder === 'function') {
    try {
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
      const bin = atob(padded)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    } catch {
      return ''
    }
  }
  const clean = b64.replace(/=+$/, '')
  let bits = 0
  let bitCount = 0
  const bytes: number[] = []
  for (let i = 0; i < clean.length; i++) {
    const val = B64_ALPHA.indexOf(clean[i])
    if (val < 0) continue
    bits = (bits << 6) | val
    bitCount += 6
    if (bitCount >= 8) {
      bitCount -= 8
      bytes.push((bits >> bitCount) & 0xff)
    }
  }
  return bytes.map(b => String.fromCharCode(b)).join('')
}

/** True when a Base64 token after `Basic` decodes to a printable, non-placeholder `user:password` pair. */
export function isBasicAuthCredential(b64: string): boolean {
  if (!/^[A-Za-z0-9+/]{12,}={0,2}$/.test(b64) || b64.length % 4 === 1) return false
  const decoded = decodeBase64Utf8(b64)
  return /^[\x20-\x7e]{1,100}:[\x20-\x7e]{3,200}$/.test(decoded) && !isPlaceholderCredential(`Basic ${b64}`)
}

export const hardcodedSecret: LineRule = (line, lineNo, _opts, ctx) => {
  if (isCommentLine(line.trim())) return []
  for (const { name, re } of SECRET_PATTERNS) {
    const m = re.exec(line)
    if (m) {
      if (FAKE_WORD.test(m[0])) continue // `xoxb-fake-token-for-testing`
      if (name === 'private key block' && isStubPemAtLine(line, ctx?.lineIndex ?? lineNo - 1, ctx?.lines)) {
        continue // single-line or multi-line stub key like "\nTEST_MOCK_KEY\n", not a real private key
      }
      return [{
        rule: 'hardcoded-secret',
        severity: 'critical',
        message: `Hardcoded ${name} in test code: ${mask(m[0], true)}`,
        line: lineNo,
        category: 'security-hygiene',
        suggestion: 'Move the credential to an env var / secret store and rotate it — it is now in git history'
      }]
    }
  }
  for (const basic of line.matchAll(BASIC_CREDENTIAL)) {
    // only a printable non-placeholder `user:password` pair counts; prose/other base64 after "Basic" is not a credential
    if (isBasicAuthCredential(basic[1])) {
      return [{
        rule: 'hardcoded-secret',
        severity: 'critical',
        message: `Hardcoded Basic auth credential in test code (${basic[1].length} chars)`,
        line: lineNo,
        category: 'security-hygiene',
        suggestion: 'Move the credential to an env var / secret store and rotate it — it is now in git history'
      }]
    }
  }
  const pw = PASSWORD_ASSIGN.exec(line)
  if (pw) {
    const value = pw[3]
    if (!PLACEHOLDER.test(value) && !isPlaceholderValue(value) && !/test|dummy|example|fake|sample|demo|mock|local|wrong|invalid|short|weak|correct|valid/i.test(value) && !/^[a-z0-9]+([-_ ][a-z0-9]+){2,}$/i.test(value) && shannon(value) >= 3) {
      return [{
        rule: 'hardcoded-secret',
        severity: 'critical',
        message: `Hardcoded ${pw[1].toLowerCase()} literal in test code: ${mask(value)}`,
        line: lineNo,
        category: 'security-hygiene',
        suggestion: 'Read it from an env var or config file excluded from git; use a dedicated test account'
      }]
    }
  }
  return []
}

// ── tls-verification-disabled ───────────────────────────────────────────────

const TLS_OFF = [
  /ignoreHTTPSErrors\s*:\s*true/,
  /rejectUnauthorized\s*:\s*false/,
  /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/,
  /configure\s+ssl\s*=\s*true/,
  /\bverify\s*=\s*False\b/,
  /InsecureSkipVerify\s*:\s*true/,
  /trustAllCerts|TrustAllStrategy|NoopHostnameVerifier/,
]

export const tlsVerificationDisabled: LineRule = (line, lineNo) => {
  if (isCommentLine(line.trim())) return []
  if (!TLS_OFF.some(re => re.test(line))) return []
  return [{
    rule: 'tls-verification-disabled',
    severity: 'warning',
    message: 'TLS certificate verification is disabled — tests would pass against a MITM / wrong host',
    line: lineNo,
    category: 'security-hygiene',
    suggestion: 'Trust the test CA explicitly (NODE_EXTRA_CA_CERTS / truststore) instead of turning verification off'
  }]
}

// ── production-target ───────────────────────────────────────────────────────

const URL_IN_LINE = /\b(?:https?|wss?):\/\/[^\s'"`<>()[\]{},;$]+/gi

function hostMatchesProductionDomain(host: string, rawDomain: string): boolean {
  const domain = rawDomain.trim().toLowerCase().replace(/\.+$/, '')
  if (!domain) return false
  if (domain.startsWith('*.')) {
    const suffix = domain.slice(2)
    return suffix.length > 0 && host.endsWith(`.${suffix}`)
  }
  return host === domain
}

export const productionTarget: LineRule = (line, lineNo, opts) => {
  const domains = opts.productionDomains ?? []
  if (domains.length === 0 || isCommentLine(line.trim())) return []
  for (const m of line.matchAll(URL_IN_LINE)) {
    const raw = m[0].replace(/:+$/, '')
    let host: string
    try {
      host = new URL(raw).hostname.toLowerCase().replace(/\.+$/, '')
    } catch {
      continue
    }
    if (!host) continue
    for (const d of domains) {
      if (hostMatchesProductionDomain(host, d)) {
        return [{
          rule: 'production-target',
          severity: 'critical',
          message: `Test references production domain "${d}" — it may mutate real data`,
          line: lineNo,
          category: 'security-hygiene',
          suggestion: 'Point tests at a dedicated test/staging environment via config'
        }]
      }
    }
  }
  return []
}

// ── real-looking-pii ────────────────────────────────────────────────────────

function luhn(digits: string): boolean {
  let sum = 0
  let dbl = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i])
    if (dbl) { n *= 2; if (n > 9) n -= 9 }
    sum += n
    dbl = !dbl
  }
  return sum % 10 === 0
}

function peselValid(p: string): boolean {
  if (!/^\d{11}$/.test(p)) return false
  const mm = Number(p.slice(2, 4)) % 20
  const dd = Number(p.slice(4, 6))
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return false
  const w = [1, 3, 7, 9, 1, 3, 7, 9, 1, 3]
  const sum = w.reduce((a, wi, i) => a + wi * Number(p[i]), 0)
  return (10 - (sum % 10)) % 10 === Number(p[10])
}

function ibanValid(raw: string): boolean {
  const iban = raw.replace(/\s/g, '').toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false
  const rearranged = iban.slice(4) + iban.slice(0, 4)
  const numeric = rearranged.replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55))
  let rem = 0
  for (const ch of numeric) rem = (rem * 10 + Number(ch)) % 97
  return rem === 1
}

const CARD_RE = /\b(?:\d[ -]?){13,19}\b/g
const IBAN_RE = /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,8}(?:\s?[A-Z0-9]{1,4})?\b/g
const PESEL_RE = /(?<![\d+.\-])\d{11}(?![\d.\-])/g
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24})\b/g
// Real-person indicator: a consumer mailbox provider, with a local part that is not an obvious placeholder
const FREE_MAIL = /(^|\.)(gmail\.com|googlemail\.com|yahoo\.[a-z.]+|hotmail\.[a-z.]+|outlook\.com|live\.com|icloud\.com|proton\.me|protonmail\.com|gmx\.[a-z]+|wp\.pl|o2\.pl|interia\.pl|onet\.pl)$/i
const PLACEHOLDER_LOCAL = /^(test|tester|user|mail|demo|fake|foo|bar|admin|noreply|no-reply|sample|dummy|qa|example|john\.?doe|jane\.?doe|alice|bob|charlie)\d*([._+-].*)?$/i
const SAFE_EMAIL_DOMAINS = /(^|\.)(example\.(com|org|net)|test|invalid|localhost|local|mailinator\.com|testpulse\.dev)$/i
// Well-known gateway test cards are not real PII
// Major-network IIN prefixes: random 13-digit timestamps and IDs rarely start like a real card
const CARD_PREFIX = /^(4|5[1-5]|2[2-7]|3[47]|6011|65|35)/
const KNOWN_TEST_CARDS = new Set(['4242424242424242', '4111111111111111', '5555555555554444', '378282246310005', '6011111111111117'])

export const realLookingPii: LineRule = (line, lineNo) => {
  if (isCommentLine(line.trim())) return []
  const hits: string[] = []

  for (const m of line.matchAll(CARD_RE)) {
    const digits = m[0].replace(/[ -]/g, '')
    if (digits.length >= 15 && digits.length <= 16 && CARD_PREFIX.test(digits) && luhn(digits) && !KNOWN_TEST_CARDS.has(digits) && !/^(\d)\1+$/.test(digits)) {
      hits.push(`card number ${mask(digits)}`)
    }
  }
  for (const m of line.matchAll(IBAN_RE)) {
    if (ibanValid(m[0])) hits.push(`IBAN ${mask(m[0].replace(/\s/g, ''))}`)
  }
  for (const m of line.matchAll(PESEL_RE)) {
    if (peselValid(m[0]) && !luhn(m[0])) hits.push(`PESEL ${mask(m[0])}`)
  }
  for (const m of line.matchAll(EMAIL_RE)) {
    const local = m[0].slice(0, m[0].lastIndexOf('@'))
    if (!SAFE_EMAIL_DOMAINS.test(m[1]) && FREE_MAIL.test(m[1]) && !PLACEHOLDER_LOCAL.test(local)) hits.push(`e-mail @${m[1]}`)
  }

  if (hits.length === 0) return []
  return [{
    rule: 'real-looking-pii',
    severity: 'warning',
    message: `Test data looks like real PII: ${hits.join(', ')}`,
    line: lineNo,
    category: 'security-hygiene',
    suggestion: 'Use generated / reserved test data (example.com e-mails, gateway test cards, synthetic IBANs)'
  }]
}

// ── secret-in-test-output ───────────────────────────────────────────────────

const OUTPUT_CALL_OPEN = /\b(?:console\.(?:log|info|debug|warn)|print|System\.out\.println|testInfo\.attach|karate\.log)\s*\(/
const KARATE_PRINT_PREFIX = /^\*\s+print\b/i
const SENSITIVE_WORD = /\b(?:token|authorization|bearer|password|passwd|secret|api(?:\s*|[_-])key|cookie)\b/i
const SENSITIVE_LABEL = /^\s*(?:token|authorization|bearer|password|passwd|secret|api[_-]?key|cookie)\s*[:=]?\s*$/i
const SENSITIVE_PREFIX_LABEL = /\b(?:token|authorization|bearer|password|passwd|secret|api[_-]?key|cookie)\s*[:=]\s*$/i
const DIAGNOSTIC_PREFIX = /\b(?:invalid|missing|expired|wrong|bad|no|empty|unknown|absent|unexpected|failed|rejected|revoked)\s+(?:[\w-]+\s+){0,2}(?:token|authorization|bearer|password|passwd|secret|api[_-]?key|cookie)\b/i
const NON_SECRET_IDENT_CASE = /^(?:has|is|no|missing|invalid|expired)[A-Z_]|(?:Count|Length|Len|Size|Exists|Present|Valid|Required|Header|Error|Status|Code|Input|Field|Button|Btn|Label|Locator|Element|Selector|Form|Modal|Toggle|Icon|Placeholder|Endpoint|Url|URL|Uri|URI|Path|Route|Name|Type|Expiry|ExpiresAt|Ttl|TTL)$/
const NON_SECRET_IDENT_SNAKE = /^(?:has|is|no|missing|invalid|expired)_|_(?:count|length|len|size|exists|present|valid|required|header|error|status|code|input|field|button|btn|label|locator|element|selector|form|modal|toggle|icon|placeholder|endpoint|url|uri|path|route|name|type|expiry|expires_at|ttl)$/i
const NON_DYNAMIC_KEYWORDS = /\b(?:true|false|null|undefined|await|typeof|void|new)\b/g

function extractOutputArgs(line: string, trimmed: string): string | null {
  if (KARATE_PRINT_PREFIX.test(trimmed)) {
    return trimmed.replace(KARATE_PRINT_PREFIX, '').trim()
  }
  const m = OUTPUT_CALL_OPEN.exec(line)
  if (!m) return null
  const start = m.index + m[0].length
  let depth = 1
  let quote: string | null = null
  let i = start
  while (i < line.length && depth > 0) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      i++
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return line.slice(start, i)
    }
    i++
  }
  return line.slice(start)
}

function analyzeOutputArgs(args: string): { nonLiteral: string; literals: string[]; hasInterpolation: boolean } {
  let nonLiteral = ''
  const literals: string[] = []
  let hasInterpolation = false
  let prevNonWs = ''
  let i = 0

  while (i < args.length) {
    const ch = args[i]
    if (ch === "'" || ch === '"') {
      const q = ch
      const inBracket = prevNonWs === '['
      i++
      let content = ''
      while (i < args.length && args[i] !== q) {
        if (args[i] === '\\' && i + 1 < args.length) {
          content += args[i + 1]
          i += 2
          continue
        }
        content += args[i]
        i++
      }
      if (i < args.length && args[i] === q) i++
      if (inBracket) {
        nonLiteral += ` ${content} `
      } else {
        literals.push(content)
        for (const interp of content.matchAll(/#\(([^)]{1,120})\)/g)) {
          hasInterpolation = true
          nonLiteral += ` ${interp[1]} `
        }
      }
      prevNonWs = q
      continue
    }
    if (ch === '`') {
      i++
      let chunk = ''
      while (i < args.length && args[i] !== '`') {
        if (args[i] === '\\' && i + 1 < args.length) {
          chunk += args[i + 1]
          i += 2
          continue
        }
        if (args[i] === '$' && args[i + 1] === '{') {
          if (chunk) { literals.push(chunk); chunk = '' }
          hasInterpolation = true
          i += 2
          let brace = 1
          let expr = ''
          while (i < args.length && brace > 0) {
            if (args[i] === '{') brace++
            else if (args[i] === '}') {
              brace--
              if (brace === 0) { i++; break }
            }
            expr += args[i]
            i++
          }
          nonLiteral += ` ${expr} `
          continue
        }
        chunk += args[i]
        i++
      }
      if (chunk) literals.push(chunk)
      if (i < args.length && args[i] === '`') i++
      prevNonWs = '`'
      continue
    }
    nonLiteral += ch
    if (!/\s/.test(ch)) prevNonWs = ch
    i++
  }

  return { nonLiteral, literals, hasInterpolation }
}

function isNonSecretIdentifier(ident: string): boolean {
  return NON_SECRET_IDENT_CASE.test(ident) || NON_SECRET_IDENT_SNAKE.test(ident)
}

function hasSensitiveIdentifier(expr: string): boolean {
  for (const m of expr.matchAll(/[A-Za-z_$][\w$-]*/g)) {
    const ident = m[0]
    if (isNonSecretIdentifier(ident)) continue
    if (SENSITIVE_WORD.test(ident)) return true
    const splitWords = ident.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ')
    if (SENSITIVE_WORD.test(splitWords)) return true
  }
  return false
}

function isSensitiveLiteralLabel(lit: string): boolean {
  if (DIAGNOSTIC_PREFIX.test(lit)) return false
  return SENSITIVE_LABEL.test(lit) || SENSITIVE_PREFIX_LABEL.test(lit)
}

export const secretInTestOutput: LineRule = (line, lineNo) => {
  const trimmed = line.trim()
  if (isCommentLine(trimmed)) return []
  const args = extractOutputArgs(line, trimmed)
  if (args === null) return []
  const { nonLiteral, literals, hasInterpolation } = analyzeOutputArgs(args)
  const hasDynamicExpr = hasInterpolation || /[A-Za-z_$][\w$]*/.test(nonLiteral.replace(NON_DYNAMIC_KEYWORDS, ' '))
  if (!hasDynamicExpr) return []
  if (!hasSensitiveIdentifier(nonLiteral) && !literals.some(isSensitiveLiteralLabel)) {
    return []
  }
  return [{
    rule: 'secret-in-test-output',
    severity: 'warning',
    message: 'Test output prints a token / credential — it will land in CI logs and reports',
    line: lineNo,
    category: 'security-hygiene',
    suggestion: 'Remove the log, or redact the value before printing'
  }]
}

// ── insecure-http ───────────────────────────────────────────────────────────

const HTTP_URL = /\bhttp:\/\/([A-Za-z0-9.-]+)/g
const LOCAL_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[^.]+$|.*\.(local|test|internal|localhost)$|host\.docker\.internal$|example\.(com|org|net)$)/i

const DOC_HOST = /(^|\.)(apache\.org|w3\.org|opensource\.org|gnu\.org|json-schema\.org|xmlsoap\.org|sun\.com|mozilla\.org|eclipse\.org|creativecommons\.org|github\.com|npmjs\.org|schemas\.[a-z.]+)$/i

export const insecureHttp: LineRule = (line, lineNo) => {
  const t = line.trim()
  if (isCommentLine(t)) return [] // comments & license headers
  for (const m of line.matchAll(HTTP_URL)) {
    if (!LOCAL_HOST.test(m[1]) && !DOC_HOST.test(m[1]) && !/xmlns/i.test(line)) {
      return [{
        rule: 'insecure-http',
        severity: 'info',
        message: `Plain http:// to external host "${m[1]}" — traffic (and any credentials) are unencrypted`,
        line: lineNo,
        category: 'security-hygiene',
        suggestion: 'Use https://, or move the base URL into environment config'
      }]
    }
  }
  return []
}

// ── entry point ─────────────────────────────────────────────────────────────

const LINE_RULES: LineRule[] = [
  hardcodedSecret,
  tlsVerificationDisabled,
  productionTarget,
  realLookingPii,
  secretInTestOutput,
  insecureHttp,
]

export function scanSecurityHygiene(source: string, opts: HygieneOptions = {}): Issue[] {
  const issues: Issue[] = []
  const lines = source.split(/\r?\n/)
  let inBlockComment = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (raw.length > 2000) {
      // Keep multi-line block-comment state synchronized without scanning minified/generated blobs.
      if (inBlockComment || raw.includes('/*')) {
        inBlockComment = stripBlockCommentsFromLine(raw, inBlockComment).inBlockComment
      }
      continue
    }
    const rawTrimmed = raw.trim()
    if (!inBlockComment && (rawTrimmed.startsWith('//') || rawTrimmed.startsWith('#') || (rawTrimmed.startsWith('*') && !KARATE_STEP.test(rawTrimmed)))) {
      continue
    }
    const stripped = stripBlockCommentsFromLine(raw, inBlockComment)
    inBlockComment = stripped.inBlockComment
    const code = stripped.code
    const codeTrimmed = code.trim()
    if (codeTrimmed.length === 0 || isCommentLine(codeTrimmed)) continue
    const ctx = { lines, lineIndex: i }
    for (const rule of LINE_RULES) issues.push(...rule(code, i + 1, opts, ctx))
  }
  return issues
}

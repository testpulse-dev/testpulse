import type { Issue } from '../types.js'
import { PROVIDER_SECRET_PATTERNS, redactSecrets } from '../utils/redact.js'

export { redactSecrets }

export interface HygieneOptions {
  productionDomains?: string[]
}

type LineRule = (line: string, lineNo: number, opts: HygieneOptions) => Issue[]

/** Reveal at most a 4-char prefix of long provider keys; short values (passwords, PII) are never partially shown. */
function mask(value: string): string {
  if (value.length < 20) return `**** (${value.length} chars)`
  return `${value.slice(0, 4)}… (${value.length} chars)`
}

const KARATE_STEP = /^\*\s+(print|url|def|set|call|callonce|match|path|header|headers|param|params|request|configure|text|json|xml|form|multipart|method|status|assert|eval|karate)\b/i
/** Comment / license-header lines. A leading `*` is a comment body unless it is a Karate step. */
function isCommentLine(trimmed: string): boolean {
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('#')) return true
  return trimmed.startsWith('*') && !KARATE_STEP.test(trimmed)
}

// ── hardcoded-secret ────────────────────────────────────────────────────────

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  ...PROVIDER_SECRET_PATTERNS,
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
]

// the key may be quoted (JSON) and the declaration typed (`const password: string = '…'`)
const PASSWORD_ASSIGN = /\b(password|passwd|pwd|secret|client_secret|api[_-]?key|auth[_-]?token)\b["']?\s{0,5}(?::\s{0,5}string\s{0,5})?[:=]\s*(['"])([^'"\s]{8,})\2/i
/** `Basic <base64 of user:password>` */
const BASIC_CREDENTIAL = /\bBasic\s+([A-Za-z0-9+/]{12,}={0,2})/
/** Obvious stand-ins: a value that says it is fake, or a trivial sequence, is not a leaked credential. */
const FAKE_WORD = /fake|dummy|mock|sample|example|placeholder|invalid|not[-_ ]?real|testing|\btest/i
const TRIVIAL_VALUE = /^(?:0?1234567890?|0123456789|(\d)\1+|abcdefgh\w*|qwerty\w*|asdf\w*)$/i
const PLACEHOLDER_PARTS = new Set(['password', 'passwd', 'pwd', 'pass', 'secret', 'token', 'key', 'hash', 'hashed', 'unused', 'used', 'none', 'null', 'empty', 'old', 'new', 'fake', 'dummy', 'foo', 'bar', 'baz', 'qux', 'your', 'my', 'some', 'any', 'value', 'string', 'example'])
function isPlaceholderValue(value: string): boolean {
  return FAKE_WORD.test(value) || TRIVIAL_VALUE.test(value) || value.split(/[-_ .]/).some(part => PLACEHOLDER_PARTS.has(part.toLowerCase()))
}
const PLACEHOLDER = /^(\$\{|#\(|<|\{\{|process\.env|changeme|password|secret|example|xxx|\*{3,}|test|dummy|placeholder)/i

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

export const hardcodedSecret: LineRule = (line, lineNo) => {
  for (const { name, re } of SECRET_PATTERNS) {
    const m = re.exec(line)
    if (m) {
      if (FAKE_WORD.test(m[0])) continue // `xoxb-fake-token-for-testing`
      if (name === 'private key block') {
        const inline = /-----BEGIN[^-]*PRIVATE KEY-----([\s\S]*?)-----END/.exec(line)
        if (inline && inline[1].replace(/\\n|\s/g, '').length < 60) continue // a one-line stub like "\nTEST_KEY\n", not a real key
      }
      return [{
        rule: 'hardcoded-secret',
        severity: 'critical',
        message: `Hardcoded ${name} in test code: ${mask(m[0])}`,
        line: lineNo,
        category: 'security-hygiene',
        suggestion: 'Move the credential to an env var / secret store and rotate it — it is now in git history'
      }]
    }
  }
  const basic = BASIC_CREDENTIAL.exec(line)
  if (basic) {
    const decoded = decodeBase64Utf8(basic[1])
    // only a printable `user:password` pair counts; other base64 after the word "Basic" is not a credential
    if (/^[\x20-\x7e]{1,100}:[\x20-\x7e]{3,200}$/.test(decoded) && !FAKE_WORD.test(decoded) && !isPlaceholderValue(decoded.slice(decoded.indexOf(':') + 1))) {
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

export const productionTarget: LineRule = (line, lineNo, opts) => {
  const domains = opts.productionDomains ?? []
  for (const d of domains) {
    const escaped = d.replace(/^\*\./, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`(^|[^A-Za-z0-9-])${escaped}([^A-Za-z0-9-]|$)`, 'i').test(line)) {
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
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g
// Real-person indicator: a consumer mailbox provider, with a local part that is not an obvious placeholder
const FREE_MAIL = /(^|\.)(gmail\.com|googlemail\.com|yahoo\.[a-z.]+|hotmail\.[a-z.]+|outlook\.com|live\.com|icloud\.com|proton\.me|protonmail\.com|gmx\.[a-z]+|wp\.pl|o2\.pl|interia\.pl|onet\.pl)$/i
const PLACEHOLDER_LOCAL = /^(test|tester|user|mail|demo|fake|foo|bar|admin|noreply|no-reply|sample|dummy|qa|example|john\.?doe|jane\.?doe)\d*([._+-].*)?$/i
const SAFE_EMAIL_DOMAINS = /(^|\.)(example\.(com|org|net)|test|invalid|localhost|local|mailinator\.com|testpulse\.dev)$/i
// Well-known gateway test cards are not real PII
// Major-network IIN prefixes: random 13-digit timestamps and IDs rarely start like a real card
const CARD_PREFIX = /^(4|5[1-5]|2[2-7]|3[47]|6011|65|35)/
const KNOWN_TEST_CARDS = new Set(['4242424242424242', '4111111111111111', '5555555555554444', '378282246310005', '6011111111111117'])

export const realLookingPii: LineRule = (line, lineNo) => {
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

const OUTPUT_CALL = /\b(console\.(log|info|debug|warn)|print|System\.out\.println|testInfo\.attach|karate\.log)\b/
const SENSITIVE_WORD = /\b(token|authorization|bearer|password|secret|api[_-]?key|cookie)\b/i

export const secretInTestOutput: LineRule = (line, lineNo) => {
  const trimmed = line.trim()
  if (isCommentLine(trimmed)) return []
  if (!OUTPUT_CALL.test(line) && !/^\s*\*\s+print\b/.test(line)) return []
  if (!SENSITIVE_WORD.test(line)) return []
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
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 2000) continue // minified / generated blobs
    for (const rule of LINE_RULES) issues.push(...rule(lines[i], i + 1, opts))
  }
  return issues
}

/**
 * Removes credentials from text before it leaves the machine or lands somewhere with a wider audience: finding
 * messages (CI logs, PR comments, SARIF, pushed runs), documents and source code uploaded or sent to an LLM.
 * Deliberately broader than the detection rule: hiding a harmless value costs nothing, leaking a real one does.
 */
export const REDACTED = '[REDACTED]'

/** Credentials recognisable by shape alone. Shared with the hardcoded-secret rule. */
export const PROVIDER_SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'AWS access key', re: /(?<![A-Za-z0-9_-])(AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_-])/ },
  { name: 'GitHub token', re: /(?<![A-Za-z0-9_-])(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}(?![A-Za-z0-9_-])/ },
  { name: 'GitHub fine-grained token', re: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{50,}(?![A-Za-z0-9_-])/ },
  { name: 'Stripe live key', re: /(?<![A-Za-z0-9_-])(sk|rk)_live_[A-Za-z0-9]{16,}(?![A-Za-z0-9_-])/ },
  { name: 'Slack token', re: /(?<![A-Za-z0-9_-])xox[abprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/ },
  { name: 'Google API key', re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/ },
  { name: 'Anthropic API key', re: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/ },
  { name: 'OpenAI API key', re: /(?<![A-Za-z0-9_-])sk-(?:proj|svcacct)-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/ },
  { name: 'OpenAI API key', re: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])/ },
  { name: 'Stripe webhook secret', re: /(?<![A-Za-z0-9_-])whsec_[A-Za-z0-9]{16,}(?![A-Za-z0-9_-])/ },
  { name: 'SendGrid API key', re: /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/ },
  { name: 'PyPI token', re: /(?<![A-Za-z0-9_-])pypi-[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/ },
  { name: 'DigitalOcean token', re: /(?<![A-Za-z0-9_-])dop_v1_[a-f0-9]{64}(?![A-Za-z0-9_-])/ },
  { name: 'GitLab token', re: /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/ },
  { name: 'npm token', re: /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9]{30,}(?![A-Za-z0-9_-])/ },
  { name: 'HuggingFace token', re: /(?<![A-Za-z0-9_-])hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9_-])/ },
  { name: 'Testpulse project token', re: /(?<![A-Za-z0-9_-])tp_[a-z0-9_-]{1,100}_[0-9a-f]{16,}(?![A-Za-z0-9_-])/i },
  { name: 'Testpulse session token', re: /(?<![A-Za-z0-9_-])tps_[0-9a-f]{32,}(?![A-Za-z0-9_-])/i },
  { name: 'Slack webhook URL', re: /https:\/\/hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9_/-]{16,}/ },
  { name: 'Discord webhook URL', re: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[0-9]{10,25}\/[A-Za-z0-9_-]{20,}/ },
  { name: 'JWT', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/ }
]

/** Precompiled global copies of provider patterns for repeated `redactSecrets` calls. */
const PROVIDER_SECRET_GLOBAL_PATTERNS: RegExp[] = PROVIDER_SECRET_PATTERNS.map(({ re }) => new RegExp(re.source, re.flags.includes('i') ? 'gi' : 'g'))

const PEM_BEGIN_STICKY = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----/y
const PEM_END_STICKY = /-----END [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----/y
const MAX_PEM_BLOCK_BODY = 20_000
// a header without a footer (truncated file): take the base64 / armor header lines that follow it
const PEM_OPEN = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,}|(?:\s|\\[nr])+[A-Za-z][A-Za-z0-9-]{0,30}:[ \t][^\r\n]{1,120})*/g

/** `scheme://user:password@host` */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{1,30}:\/\/)([^/\s:@'"`]{0,200}):([^/\s'"`]{1,1024})@/gi
/** `https://<token>@host` (single credential token in HTTP(S) authority userinfo without `:`) */
const URL_TOKEN_CREDENTIAL = /\b(https?:\/\/)([^\s/?#@:'"`]{1,1024})@/gi

/** `Bearer …`, `Basic …`: the value must look random, so prose such as "Basic authentication" is left alone. */
const AUTH_SCHEME = /\b(Bearer|Basic|ApiKey|Token)([ \t]+)([A-Za-z0-9._~+/=-]{12,})/gi
const looksRandom = (v: string) => /[0-9+/=]/.test(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v.slice(1)))

const SECRET_KEY = '(?:password|passwd|pwd|secret|api[_-]?key|token|private[_-]?key|credentials?|authorization|signing[_-]?key|encryption[_-]?key|master[_-]?key|access[_-]?key|cookie)'
/** `.set('x-api-key', '…')`, `.header('Authorization', '…')`, `.setHeader(...)` */
const HEADER_CALL_SECRET = /(\.(?:set|header|setHeader|append|withHeader)\s{0,5}\(\s{0,5}(["'`])[\w-]{0,30}(?:authorization|api[_-]?key|token|secret|cookie|signature|credential)[\w-]{0,30}\2\s{0,5},\s{0,5})(["'`])((?:\\[^\n]|(?!\3)[^\\\n]){1,4096})\3/gi
/** `.auth().basic('user', 'pass')`, `.auth().preemptive().basic('user', 'pass')`, `.auth().digest('user', 'pass')` */
const AUTH_BASIC_CALL = /(\.auth\s{0,5}\(\s{0,5}\)\s{0,5}\.(?:preemptive\s{0,5}\(\s{0,5}\)\s{0,5}\.)?(?:basic|digest)\s{0,5}\(\s{0,5}(["'`])(?:\\[^\n]|(?!\2)[^\\\n]){0,200}\2\s{0,5},\s{0,5})(["'`])((?:\\[^\n]|(?!\3)[^\\\n]){1,4096})\3/gi
/** `.auth().oauth2('token')` */
const AUTH_OAUTH_CALL = /(\.auth\s{0,5}\(\s{0,5}\)\s{0,5}\.oauth2\s{0,5}\(\s{0,5})(["'`])((?:\\[^\n]|(?!\2)[^\\\n]){1,4096})\2/gi
/** `.auth('user', 'pass')` (supertest / Playwright style) */
const SUPERTEST_AUTH_CALL = /(\.auth\s{0,5}\(\s{0,5}(["'`])(?:\\[^\n]|(?!\2)[^\\\n]){0,200}\2\s{0,5},\s{0,5})(["'`])((?:\\[^\n]|(?!\3)[^\\\n]){1,4096})\3/gi
/** URL query parameters: `?api_key=...`, `&access_token=...`, `&token=...`, `&secret=...`, `&sig=...`, `&signature=...`, `&password=...` */
const QUERY_SECRET = /([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|id[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|sig|signature|password|passwd|pwd)=)([^&#\s'"`)}>\]]{1,4096})/gi
/** `password = '…'`, `"apiKey": "…"`, `const accessToken: string = "…"`, `'x-api-key': '…'` */
const QUOTED_ASSIGNMENT = new RegExp(
  // a "value" starting with punctuation is the closing quote of `'password=' + x`, not an opening one
  `(${SECRET_KEY}[\\w-]{0,40}["']?(?:\\s{0,5}:\\s{0,5}string(?:\\s{0,5}\\|\\s{0,5}\\w{1,20}){0,3})?\\s{0,5}[:=]\\s{0,5})(["'\`])(?![\\s,)}\\]+;])((?:\\\\[^\\n]|(?!\\2)[^\\\\\\n]){4,4096})\\2`,
  'gi'
)
/** `.env` and `.properties` lines: `API_KEY=…`, `spring.datasource.password=…`. Repetitions are bounded: this runs on large client input. */
const ENV_ASSIGNMENT = /^([ \t]*(?:export[ \t]+)?(?:[A-Z0-9_]{0,60}(?:PASSWORD|PASSWD|SECRET|API_?KEY|TOKEN|PRIVATE_KEY|AUTHORIZATION|SIGNING_?KEY|ENCRYPTION_?KEY|MASTER_?KEY|ACCESS_?KEY|COOKIE)[A-Z0-9_]{0,60}|[\w-]{1,60}(?:\.[\w-]{1,60}){0,10}\.(?:password|secret|token|api[_-]?key|authorization|signing[_-]?key|encryption[_-]?key|master[_-]?key|access[_-]?key|cookie))[ \t]*[=:][ \t]*)(?![ \t'"`{[]|\$\{|#\()([^\s;,()]{6,})[ \t]*$/gm
/** Unquoted YAML/config pairs such as `password: MyRealProdPassword123` or `api_key: s3cr3tValu3`. */
const YAML_ASSIGNMENT = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?[\\w.-]{0,40}${SECRET_KEY}[\\w.-]{0,20}[ \\t]*:[ \\t]*)(?![ \\t'"\`{[|>*&]|\\$\\{|#\\(|#(?:\\s|$))([^\\s;,()]{6,})([ \\t]+#[^\\r\\n]*|[ \\t]*)$`,
  'gim'
)
/** Tight `key=value` pairs inside logs or failure messages (e.g. `password=MySecret123`). */
const TIGHT_SECRET_EQ = new RegExp(
  `((?<![A-Za-z0-9])${SECRET_KEY}=)(?![\\s'"\`{[]|\\$\\{|#\\()([^\\s&,;()'"\`]{6,})`,
  'gi'
)

/** Values that point at a secret kept elsewhere, or are plainly not one. Leading `/` only exempts path-like strings. */
const NOT_A_SECRET = /^(?:\$\{|#\(|<[^>\s]{1,60}>$|\{\{|process\.env|\/[\w./-]+$|https?:\/\/(?![^/]*@)|\*{3,}|\[REDACTED\])/i
const YAML_NON_SECRET = /^(?:string|number|boolean|unknown|object|symbol|bigint|undefined|never|void|null|true|false|required|optional|readonly|default|nullable|auto|none|empty|changeme|placeholder|example|dummy|sample|mock|todo|tbd|env\.[A-Za-z0-9_]+|this\.[A-Za-z0-9_.-]+|(?:req|res|ctx|cfg|config|opts|options|props|args|params|input|data|body|user|payload|response|request|settings|secret|secrets)\.[A-Za-z0-9_.-]+)$/i

function isNonSecretValue(value: string): boolean {
  if (NOT_A_SECRET.test(value)) return true
  const scheme = /^(?:Bearer|Basic|ApiKey|Token)[ \t]+([^\r\n]+)$/i.exec(value)
  return Boolean(scheme && NOT_A_SECRET.test(scheme[1]))
}

/** Replacement that keeps the line count, so line numbers still point at the right place. */
const hidden = (match: string) => REDACTED + '\n'.repeat(match.split('\n').length - 1)

/** Linear-time PEM block redactor (avoids O(N^2) regex backtracking on repeated BEGIN headers). */
function redactPemBlocks(text: string): string {
  if (!text.includes('-----BEGIN ')) return text
  let out = text
  let nextEndIdx = text.indexOf('-----END ', 0)
  if (nextEndIdx !== -1) {
    const chunks: string[] = []
    let lastEmit = 0
    let cursor = 0
    while (cursor < text.length && nextEndIdx !== -1) {
      const beginIdx = text.indexOf('-----BEGIN ', cursor)
      if (beginIdx === -1) break
      PEM_BEGIN_STICKY.lastIndex = beginIdx
      const beginMatch = PEM_BEGIN_STICKY.exec(text)
      if (!beginMatch) {
        cursor = beginIdx + 11
        continue
      }
      const afterBegin = beginIdx + beginMatch[0].length
      if (nextEndIdx < afterBegin) {
        nextEndIdx = text.indexOf('-----END ', afterBegin)
        if (nextEndIdx === -1) break
      }
      const nextBeginIdx = text.indexOf('-----BEGIN ', afterBegin)
      if (nextBeginIdx !== -1 && nextBeginIdx < nextEndIdx) {
        cursor = nextBeginIdx
        continue
      }
      const searchEndLimit = Math.min(
        nextBeginIdx === -1 ? text.length : nextBeginIdx,
        afterBegin + MAX_PEM_BLOCK_BODY
      )
      let endIdx = nextEndIdx
      let matchedEnd = -1
      while (endIdx !== -1 && endIdx <= searchEndLimit) {
        PEM_END_STICKY.lastIndex = endIdx
        const endMatch = PEM_END_STICKY.exec(text)
        if (endMatch) {
          matchedEnd = endIdx + endMatch[0].length
          break
        }
        endIdx = text.indexOf('-----END ', endIdx + 9)
      }
      if (matchedEnd !== -1) {
        chunks.push(text.slice(lastEmit, beginIdx), hidden(text.slice(beginIdx, matchedEnd)))
        lastEmit = matchedEnd
        cursor = matchedEnd
      } else {
        if (endIdx === -1) break
        nextEndIdx = endIdx
        cursor = nextBeginIdx !== -1 && nextBeginIdx < nextEndIdx ? nextBeginIdx : afterBegin
      }
    }
    if (chunks.length > 0) {
      chunks.push(text.slice(lastEmit))
      out = chunks.join('')
    }
  }
  return out.includes('-----BEGIN ') ? out.replace(PEM_OPEN, hidden) : out
}

export function redactSecrets(text: string): string {
  let out = redactPemBlocks(text)
  for (const re of PROVIDER_SECRET_GLOBAL_PATTERNS) out = out.replace(re, REDACTED)
  return out
    .replace(URL_CREDENTIALS, (_m, scheme: string) => `${scheme}${REDACTED}@`)
    .replace(URL_TOKEN_CREDENTIAL, (_m, scheme: string) => `${scheme}${REDACTED}@`)
    .replace(AUTH_SCHEME, (m, scheme: string, gap: string, value: string) => (looksRandom(value) ? `${scheme}${gap}${REDACTED}` : m))
    .replace(HEADER_CALL_SECRET, (m, head: string, _q1: string, quote: string, value: string) => (isNonSecretValue(value) ? m : `${head}${quote}${REDACTED}${quote}`))
    .replace(AUTH_BASIC_CALL, (m, head: string, _q1: string, quote: string, value: string) => (isNonSecretValue(value) ? m : `${head}${quote}${REDACTED}${quote}`))
    .replace(AUTH_OAUTH_CALL, (m, head: string, quote: string, value: string) => (isNonSecretValue(value) ? m : `${head}${quote}${REDACTED}${quote}`))
    .replace(SUPERTEST_AUTH_CALL, (m, head: string, _q1: string, quote: string, value: string) => (isNonSecretValue(value) ? m : `${head}${quote}${REDACTED}${quote}`))
    .replace(QUERY_SECRET, (m, head: string, value: string) => (NOT_A_SECRET.test(value) ? m : `${head}${REDACTED}`))
    .replace(QUOTED_ASSIGNMENT, (m, head: string, quote: string, value: string) => (isNonSecretValue(value) ? m : `${head}${quote}${REDACTED}${quote}`))
    .replace(ENV_ASSIGNMENT, (m, head: string, value: string) => (NOT_A_SECRET.test(value) ? m : `${head}${REDACTED}`))
    .replace(YAML_ASSIGNMENT, (m, head: string, value: string, tail: string) => (isNonSecretValue(value) || YAML_NON_SECRET.test(value) ? m : `${head}${REDACTED}${tail}`))
    .replace(TIGHT_SECRET_EQ, (m, head: string, value: string) => (isNonSecretValue(value) || YAML_NON_SECRET.test(value) ? m : `${head}${REDACTED}`))
}

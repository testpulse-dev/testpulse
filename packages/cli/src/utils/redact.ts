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
  { name: 'GitLab token', re: /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/ },
  { name: 'npm token', re: /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9]{30,}(?![A-Za-z0-9_-])/ },
  { name: 'HuggingFace token', re: /(?<![A-Za-z0-9_-])hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9_-])/ },
  { name: 'JWT', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/ }
]

const PEM_BLOCK = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]{0,20000}?-----END [A-Z ]{0,30}PRIVATE KEY-----/g
// a header without a footer (truncated file): take the base64 lines that follow it
const PEM_OPEN = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,})*/g

/** `scheme://user:password@host` */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{1,30}:\/\/)([^/\s:@'"`]{0,200}):([^/\s'"`]{1,200})@/gi

/** `Bearer …`, `Basic …`: the value must look random, so prose such as "Basic authentication" is left alone. */
const AUTH_SCHEME = /\b(Bearer|Basic|ApiKey|Token)([ \t]+)([A-Za-z0-9._~+/=-]{12,})/gi
const looksRandom = (v: string) => /[0-9+/=]/.test(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v.slice(1)))

const SECRET_KEY = '(?:password|passwd|pwd|secret|api[_-]?key|token|private[_-]?key|credentials?)'
/** `password = '…'`, `"apiKey": "…"`, `const accessToken: string = "…"`, `'x-api-key': '…'` */
const QUOTED_ASSIGNMENT = new RegExp(
  // a "value" starting with punctuation is the closing quote of `'password=' + x`, not an opening one
  `(${SECRET_KEY}[\\w-]{0,40}["']?(?:\\s{0,5}:\\s{0,5}string(?:\\s{0,5}\\|\\s{0,5}\\w{1,20}){0,3})?\\s{0,5}[:=]\\s{0,5})(["'\`])(?![\\s,)}\\]+;])((?:\\\\[^\\n]|(?!\\2)[^\\\\\\n]){4,500})\\2`,
  'gi'
)
/** `.env` and `.properties` lines: `API_KEY=…`, `spring.datasource.password=…`. Repetitions are bounded: this runs on large client input. */
const ENV_ASSIGNMENT = /^([ \t]*(?:export[ \t]+)?(?:[A-Z0-9_]{0,60}(?:PASSWORD|PASSWD|SECRET|API_?KEY|TOKEN|PRIVATE_KEY)[A-Z0-9_]{0,60}|[\w-]{1,60}(?:\.[\w-]{1,60}){0,10}\.(?:password|secret|token|api[_-]?key))[ \t]*[=:][ \t]*)(?![ \t'"`<{[]|\$\{|#\()([^\s;,()]{6,})[ \t]*$/gm

/** Values that point at a secret kept elsewhere, or are plainly not one. */
const NOT_A_SECRET = /^(?:\$\{|#\(|<|\{\{|process\.env|\/|https?:\/\/(?![^/]*@)|\*{3,}|\[REDACTED\])/i

/** Replacement that keeps the line count, so line numbers still point at the right place. */
const hidden = (match: string) => REDACTED + '\n'.repeat(match.split('\n').length - 1)

export function redactSecrets(text: string): string {
  let out = text.replace(PEM_BLOCK, hidden).replace(PEM_OPEN, hidden)
  for (const { re } of PROVIDER_SECRET_PATTERNS) out = out.replace(new RegExp(re.source, 'g'), REDACTED)
  return out
    .replace(URL_CREDENTIALS, (_m, scheme: string) => `${scheme}${REDACTED}@`)
    .replace(AUTH_SCHEME, (m, scheme: string, gap: string, value: string) => (looksRandom(value) ? `${scheme}${gap}${REDACTED}` : m))
    .replace(QUOTED_ASSIGNMENT, (m, head: string, quote: string, value: string) => (NOT_A_SECRET.test(value) ? m : `${head}${quote}${REDACTED}${quote}`))
    .replace(ENV_ASSIGNMENT, (m, head: string, value: string) => (NOT_A_SECRET.test(value) ? m : `${head}${REDACTED}`))
}

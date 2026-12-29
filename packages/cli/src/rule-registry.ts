import type { IssueSeverity, RuleCategory } from './types.js'

export type RuleFramework = 'playwright' | 'karate' | 'cucumber' | 'selenium' | 'cypress' | 'vitest' | 'jest'

export interface RuleMeta {
  id: string
  category: RuleCategory
  frameworks: RuleFramework[]
  severity: IssueSeverity
  description: string
  /** Off unless the project enables it in .testpulse/config.json (`"rule": {}` or `{ "off": false }`). */
  defaultOff?: boolean
}

export const RULE_REGISTRY: Record<string, RuleMeta> = {
  // ── Playwright: existing ────────────────────────────────────────────────
  'no-assertion': {
    id: 'no-assertion', category: 'ai-slop', frameworks: ['playwright', 'cypress', 'vitest', 'jest'],
    severity: 'critical', description: 'Test has no assertion (warning instead of critical when it only calls helpers or page objects that might assert)'
  },
  'no-hard-wait': {
    id: 'no-hard-wait', category: 'ai-slop', frameworks: ['playwright', 'cucumber', 'cypress'],
    severity: 'warning', description: 'page.waitForTimeout() — use auto-waiting locators'
  },
  'missing-await': {
    id: 'missing-await', category: 'ai-slop', frameworks: ['playwright', 'cucumber'],
    severity: 'critical', description: 'Async Playwright method called without await'
  },
  'no-css-selector': {
    id: 'no-css-selector', category: 'ai-slop', frameworks: ['playwright', 'cucumber'],
    severity: 'warning', description: 'CSS selector — prefer getByRole / getByTestId'
  },
  'no-generic-name': {
    id: 'no-generic-name', category: 'ai-slop', frameworks: ['playwright'],
    severity: 'warning', description: 'Generic test name (test, foo, under 5 chars)'
  },
  'playwright-test-only': {
    id: 'playwright-test-only', category: 'ai-slop', frameworks: ['playwright'],
    severity: 'critical', description: 'test.only() left in code — skips all other tests in CI'
  },
  'playwright-conditional-in-test': {
    id: 'playwright-conditional-in-test', category: 'ai-slop', frameworks: ['playwright'],
    severity: 'warning', description: 'if/switch at top level of test — tests should be deterministic'
  },
  'playwright-hardcoded-timeout': {
    id: 'playwright-hardcoded-timeout', category: 'ai-slop', frameworks: ['playwright'],
    severity: 'warning', description: 'test.setTimeout(N > 30s) can mask flakiness (off by default: long end-to-end flows legitimately need it; 144 findings on one real suite, none checked as a defect)',
    defaultOff: true
  },

  // ── Playwright: Faza 1 — AI slop ───────────────────────────────────────
  'tautological-assertion': {
    id: 'tautological-assertion', category: 'ai-slop', frameworks: ['playwright', 'cypress', 'vitest', 'jest'],
    severity: 'critical', description: 'Assertion that can never fail (expect(true).toBe(true))'
  },
  'swallowed-error': {
    id: 'swallowed-error', category: 'ai-slop', frameworks: ['playwright', 'cypress', 'vitest', 'jest'],
    severity: 'critical', description: 'Empty catch block or .catch(() => {}) silences failures'
  },
  'commented-out-assertion': {
    id: 'commented-out-assertion', category: 'ai-slop', frameworks: ['playwright', 'cypress', 'vitest', 'jest'],
    severity: 'warning', description: 'expect() commented out — assertion not running'
  },
  'weak-assertion-only': {
    id: 'weak-assertion-only', category: 'ai-slop', frameworks: ['playwright', 'vitest', 'jest'],
    severity: 'warning', description: 'Only toBeDefined / toBeTruthy assertions: nothing about the value is verified'
  },
  'snapshot-only': {
    id: 'snapshot-only', category: 'ai-slop', frameworks: ['playwright'],
    severity: 'info', description: 'All assertions are snapshots — intent hidden, regressions silent'
  },
  'happy-path-only': {
    id: 'happy-path-only', category: 'ai-slop', frameworks: ['playwright', 'vitest', 'jest'],
    severity: 'warning', description: 'API test file where no asserted call expects a 4xx / unauthorised outcome'
  },
  'name-body-mismatch': {
    id: 'name-body-mismatch', category: 'ai-slop', frameworks: ['playwright', 'vitest', 'jest'],
    severity: 'warning', description: 'Test name promises a failure (reject, 401, expired…) but the test asserts a 2xx response'
  },
  'copy-paste-variant': {
    id: 'copy-paste-variant', category: 'ai-slop', frameworks: ['playwright'],
    severity: 'warning', description: 'Several tests differ only in data values: consolidate with a for (const ... of ...) loop'
  },
  'broad-status-assertion': {
    id: 'broad-status-assertion', category: 'ai-slop', frameworks: ['playwright', 'cypress', 'vitest', 'jest'],
    severity: 'warning', description: 'Overly broad HTTP status check (e.g. < 500 or mixing 2xx and 4xx) passes on both success and failure'
  },
  'overmocked-e2e': {
    id: 'overmocked-e2e', category: 'ai-slop', frameworks: ['playwright'],
    severity: 'warning', description: 'Test statically mocks its sole endpoint via page.route() without verifying the outgoing request or exercising UI logic'
  },

  // ── Karate: existing ────────────────────────────────────────────────────
  'karate-no-assertion': {
    id: 'karate-no-assertion', category: 'ai-slop', frameworks: ['karate'],
    severity: 'critical', description: 'Scenario with no Then/match/status/assert'
  },
  'karate-empty-scenario': {
    id: 'karate-empty-scenario', category: 'ai-slop', frameworks: ['karate', 'cucumber'],
    severity: 'critical', description: 'Scenario with zero steps'
  },
  'karate-explicit-sleep': {
    id: 'karate-explicit-sleep', category: 'ai-slop', frameworks: ['karate'],
    severity: 'warning', description: 'helpers.sleep() / utils.pause() / Thread.sleep() — use retry'
  },
  'karate-hardcoded-auth-token': {
    id: 'karate-hardcoded-auth-token', category: 'security-hygiene', frameworks: ['karate', 'cucumber'],
    severity: 'critical', description: 'Bearer JWT / API key literal in step'
  },
  'karate-hardcoded-uuid': {
    id: 'karate-hardcoded-uuid', category: 'ai-slop', frameworks: ['karate'],
    severity: 'warning', description: 'Literal UUID in step — generate per-run with karate.uuid()'
  },
  'karate-hardcoded-localhost-url': {
    id: 'karate-hardcoded-localhost-url', category: 'security-hygiene', frameworks: ['karate', 'cucumber'],
    severity: 'warning', description: 'http://localhost in step — move to karate-config.js'
  },
  'karate-generic-scenario-name': {
    id: 'karate-generic-scenario-name', category: 'ai-slop', frameworks: ['karate', 'cucumber'],
    severity: 'warning', description: 'Generic scenario name (test, foo, under 5 chars)'
  },
  'karate-repeated-setup': {
    id: 'karate-repeated-setup', category: 'ai-slop', frameworks: ['karate', 'cucumber'],
    severity: 'warning', description: '3+ scenarios share identical first 3 steps — use Background'
  },
  'karate-unchecked-http-call': {
    id: 'karate-unchecked-http-call', category: 'ai-slop', frameworks: ['karate'],
    severity: 'warning', description: 'HTTP method call with no subsequent status/match assertion'
  },
  'karate-duplicate-scenario': {
    id: 'karate-duplicate-scenario', category: 'ai-slop', frameworks: ['karate', 'cucumber'],
    severity: 'warning', description: 'Byte-identical step sequences — copy-paste detected'
  },
  'karate-data-variation-duplicate': {
    id: 'karate-data-variation-duplicate', category: 'ai-slop', frameworks: ['karate', 'cucumber'],
    severity: 'info', description: 'Same structure, different literals — use Scenario Outline (off by default: explicit per-case scenarios are often intentional)',
    defaultOff: true
  },
  'karate-duplicate-assertion': {
    id: 'karate-duplicate-assertion', category: 'ai-slop', frameworks: ['karate'],
    severity: 'warning', description: 'Same match repeated on the same HTTP response window'
  },
  'karate-configure-retry-in-scenario': {
    id: 'karate-configure-retry-in-scenario', category: 'ai-slop', frameworks: ['karate'],
    severity: 'warning', description: 'Ad-hoc configure retry/timeout in scenario — move to karate-config.js'
  },
  'karate-endpoint-coverage-overlap': {
    id: 'karate-endpoint-coverage-overlap', category: 'ai-slop', frameworks: ['karate'],
    severity: 'info', description: '3+ scenarios hitting the same endpoint (off by default: several scenarios per endpoint is normal; measured 8,348 findings on one real suite)',
    defaultOff: true
  },
  'karate-print-in-test': {
    id: 'karate-print-in-test', category: 'ai-slop', frameworks: ['karate'],
    severity: 'info', description: '* print left in committed test'
  },
  'karate-excessive-retry-window': {
    id: 'karate-excessive-retry-window', category: 'ai-slop', frameworks: ['karate'],
    severity: 'warning', description: 'Retry window > 60s — masks slow or unreliable infrastructure'
  },
  'karate-retry-plus-sleep': {
    id: 'karate-retry-plus-sleep', category: 'ai-slop', frameworks: ['karate'],
    severity: 'warning', description: 'configure retry + explicit sleep — redundant and slow'
  },

  // ── Cucumber ────────────────────────────────────────────────────────────
  'cucumber-empty-step-body': {
    id: 'cucumber-empty-step-body', category: 'ai-slop', frameworks: ['cucumber'],
    severity: 'critical', description: 'Step implementation is empty — always passes'
  },
  'cucumber-console-in-step': {
    id: 'cucumber-console-in-step', category: 'ai-slop', frameworks: ['cucumber'],
    severity: 'info', description: 'console.log left in a step definition'
  },
  'cucumber-java-empty-step-body': {
    id: 'cucumber-java-empty-step-body', category: 'ai-slop', frameworks: ['cucumber'],
    severity: 'critical', description: 'Cucumber Java step method body is empty — silently passes'
  },
  'cucumber-java-explicit-sleep': {
    id: 'cucumber-java-explicit-sleep', category: 'ai-slop', frameworks: ['cucumber'],
    severity: 'warning', description: 'Thread.sleep / TimeUnit.sleep / helper sleep inside a Cucumber Java step — use explicit waits or retry'
  },
  'cucumber-java-print-in-step': {
    id: 'cucumber-java-print-in-step', category: 'ai-slop', frameworks: ['cucumber'],
    severity: 'info', description: 'System.out / System.err print left in a Cucumber Java step'
  },

  // ── Security hygiene (all frameworks) ───────────────────────────────────
  'hardcoded-secret': {
    id: 'hardcoded-secret', category: 'security-hygiene', frameworks: ['playwright', 'karate', 'cucumber', 'cypress', 'vitest', 'jest', 'selenium'],
    severity: 'critical', description: 'API key / token / password literal in test code'
  },
  'tls-verification-disabled': {
    id: 'tls-verification-disabled', category: 'security-hygiene', frameworks: ['playwright', 'karate', 'cucumber', 'cypress', 'vitest', 'jest', 'selenium'],
    severity: 'warning', description: 'TLS certificate verification turned off'
  },
  'production-target': {
    id: 'production-target', category: 'security-hygiene', frameworks: ['playwright', 'karate', 'cucumber', 'cypress', 'vitest', 'jest', 'selenium'],
    severity: 'critical', description: 'Test references a production domain (configured in .testpulse/config.json)'
  },
  'real-looking-pii': {
    id: 'real-looking-pii', category: 'security-hygiene', frameworks: ['playwright', 'karate', 'cucumber', 'cypress', 'vitest', 'jest', 'selenium'],
    severity: 'warning', description: 'Valid card (Luhn) / IBAN / PESEL / non-reserved e-mail in test data'
  },
  'secret-in-test-output': {
    id: 'secret-in-test-output', category: 'security-hygiene', frameworks: ['playwright', 'karate', 'cucumber', 'cypress', 'vitest', 'jest', 'selenium'],
    severity: 'warning', description: 'Token / credential printed to test output'
  },
  'insecure-http': {
    id: 'insecure-http', category: 'security-hygiene', frameworks: ['playwright', 'karate', 'cucumber', 'cypress', 'vitest', 'jest', 'selenium'],
    severity: 'info', description: 'Plain http:// to a non-local host'
  },

  // ── AI-app (tests of LLM-backed apps) ───────────────────────────────────
  'nondeterministic-exact-match': {
    id: 'nondeterministic-exact-match', category: 'ai-app', frameworks: ['playwright', 'karate', 'cucumber', 'cypress', 'vitest', 'jest', 'selenium'],
    severity: 'warning', description: 'Exact string match on LLM output — flaky by nature'
  },
  'eval-without-baseline': {
    id: 'eval-without-baseline', category: 'ai-app', frameworks: ['playwright', 'karate', 'cucumber', 'cypress', 'vitest', 'jest', 'selenium'],
    severity: 'warning', description: 'Eval score checked only for existence / > 0 — no baseline'
  },

  'status-only-success': {
    id: 'status-only-success', category: 'ai-slop', frameworks: ['playwright', 'cypress', 'vitest', 'jest'],
    severity: 'warning', description: 'API test asserts only a 2xx status — returned/changed data never verified'
  },
  'karate-status-only-success': {
    id: 'karate-status-only-success', category: 'ai-slop', frameworks: ['karate'],
    severity: 'warning', description: 'Scenario asserts only a 2xx status and never checks the response body'
  },

  'vacuous-loop-assertion': {
    id: 'vacuous-loop-assertion', category: 'ai-slop', frameworks: ['playwright', 'cypress', 'vitest', 'jest'],
    severity: 'warning', description: 'Assertions inside a loop over a list never checked for emptiness'
  },
  // ── Selenium (Java: JUnit, TestNG, Cucumber steps, Page Objects) ────────────
  'selenium-no-assertion': {
    id: 'selenium-no-assertion', category: 'ai-slop', frameworks: ['selenium', 'cucumber'],
    severity: 'warning', description: 'JUnit/TestNG @Test or Cucumber @Then with no assertion and no fail-on-timeout wait (page-object-only calls are noted separately)'
  },
  'selenium-thread-sleep': {
    id: 'selenium-thread-sleep', category: 'ai-slop', frameworks: ['selenium', 'cucumber'],
    severity: 'warning', description: 'Thread.sleep() in tests, steps or page objects instead of WebDriverWait'
  },
  'selenium-empty-catch': {
    id: 'selenium-empty-catch', category: 'ai-slop', frameworks: ['selenium', 'cucumber'],
    severity: 'warning', description: 'Empty catch block swallows a failure'
  },
  'selenium-tautological-assertion': {
    id: 'selenium-tautological-assertion', category: 'ai-slop', frameworks: ['selenium', 'cucumber'],
    severity: 'critical', description: 'assertTrue(true), assertFalse(false), assertEquals(x, x): can never fail'
  },
  'selenium-implicit-plus-explicit-wait': {
    id: 'selenium-implicit-plus-explicit-wait', category: 'ai-slop', frameworks: ['selenium', 'cucumber'],
    severity: 'warning', description: 'implicitlyWait mixed with WebDriverWait in one file: timeouts add up unpredictably'
  },
}

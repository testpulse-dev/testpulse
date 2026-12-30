# Rule reference

_Generated from `packages/cli/src/rule-registry.ts` (56 rules). Do not edit by hand: run `node scripts/gen-rules-doc.mjs`._

Severity scoring (v2 density): weights are critical 10, warning 3, info 1 over the number of analysed tests (minimum 10), mapped to a 0–100 score and A–F grade (any critical caps the grade at B and exits 1 unless `--no-exit` is passed). See [docs/CONFIG.md](CONFIG.md) for the exact formula.
Rules are heuristics and can be wrong; see [docs/VALIDATION.md](VALIDATION.md) for how they were measured and [docs/CONFIG.md](CONFIG.md) to silence or re-grade one.

## Test quality ("AI slop")

| Rule | Severity | Frameworks | What it catches |
| --- | --- | --- | --- |
| `broad-status-assertion` | ⚠ warning | playwright, cypress, vitest, jest | Overly broad HTTP status check (e.g. < 500 or mixing 2xx and 4xx) passes on both success and failure |
| `commented-out-assertion` | ⚠ warning | playwright, cypress, vitest, jest | expect() commented out — assertion not running |
| `copy-paste-variant` | ⚠ warning | playwright | Several tests differ only in data values: consolidate with a for (const ... of ...) loop |
| `cucumber-console-in-step` | ℹ info | cucumber | console.log left in a step definition |
| `cucumber-empty-step-body` | ✗ critical | cucumber | Step implementation is empty — always passes |
| `cucumber-java-empty-step-body` | ✗ critical | cucumber | Cucumber Java step method body is empty — silently passes |
| `cucumber-java-explicit-sleep` | ⚠ warning | cucumber | Thread.sleep / TimeUnit.sleep / helper sleep inside a Cucumber Java step — use explicit waits or retry |
| `cucumber-java-print-in-step` | ℹ info | cucumber | System.out / System.err print left in a Cucumber Java step |
| `happy-path-only` | ⚠ warning | playwright, vitest, jest | API test file where no asserted call expects a 4xx / unauthorised outcome |
| `karate-configure-retry-in-scenario` | ⚠ warning | karate | Ad-hoc configure retry/timeout in scenario — move to karate-config.js |
| `karate-data-variation-duplicate` | ℹ info | karate, cucumber | **Off by default.** Same structure, different literals — use Scenario Outline (off by default: explicit per-case scenarios are often intentional) |
| `karate-duplicate-assertion` | ⚠ warning | karate | Same match repeated on the same HTTP response window |
| `karate-duplicate-scenario` | ⚠ warning | karate, cucumber | Byte-identical step sequences — copy-paste detected |
| `karate-empty-scenario` | ✗ critical | karate, cucumber | Scenario with zero steps |
| `karate-endpoint-coverage-overlap` | ℹ info | karate | **Off by default.** 3+ scenarios hitting the same endpoint (off by default: several scenarios per endpoint is normal; measured 8,348 findings on one real suite) |
| `karate-excessive-retry-window` | ⚠ warning | karate | Retry window > 60s — masks slow or unreliable infrastructure |
| `karate-explicit-sleep` | ⚠ warning | karate | helpers.sleep() / utils.pause() / Thread.sleep() — use retry |
| `karate-generic-scenario-name` | ⚠ warning | karate, cucumber | Generic scenario name (test, foo, under 5 chars) |
| `karate-hardcoded-uuid` | ⚠ warning | karate | Literal UUID in step — generate per-run with karate.uuid() |
| `karate-no-assertion` | ✗ critical | karate | Scenario with no Then/match/status/assert |
| `karate-print-in-test` | ℹ info | karate | * print left in committed test |
| `karate-repeated-setup` | ⚠ warning | karate, cucumber | 3+ scenarios share identical first 3 steps — use Background |
| `karate-retry-plus-sleep` | ⚠ warning | karate | configure retry + explicit sleep — redundant and slow |
| `karate-status-only-success` | ⚠ warning | karate | Scenario asserts only a 2xx status and never checks the response body |
| `karate-unchecked-http-call` | ⚠ warning | karate | HTTP method call with no subsequent status/match assertion |
| `missing-await` | ✗ critical | playwright, cucumber | Async Playwright method called without await |
| `name-body-mismatch` | ⚠ warning | playwright, vitest, jest | Test name promises a failure (reject, 401, expired…) but the test asserts a 2xx response |
| `no-assertion` | ✗ critical | playwright, cypress, vitest, jest | Test has no assertion (warning instead of critical when it only calls helpers or page objects that might assert) |
| `no-css-selector` | ⚠ warning | playwright, cucumber | CSS selector — prefer getByRole / getByTestId |
| `no-generic-name` | ⚠ warning | playwright | Generic test name (test, foo, under 5 chars) |
| `no-hard-wait` | ⚠ warning | playwright, cucumber, cypress | page.waitForTimeout() — use auto-waiting locators |
| `overmocked-e2e` | ⚠ warning | playwright | Test statically mocks its sole endpoint via page.route() without verifying the outgoing request or exercising UI logic |
| `playwright-conditional-in-test` | ⚠ warning | playwright | if/switch at top level of test — tests should be deterministic |
| `playwright-hardcoded-timeout` | ⚠ warning | playwright | **Off by default.** test.setTimeout(N > 30s) can mask flakiness (off by default: long end-to-end flows legitimately need it; 144 findings on one real suite, none checked as a defect) |
| `playwright-test-only` | ✗ critical | playwright | test.only() left in code — skips all other tests in CI |
| `selenium-empty-catch` | ⚠ warning | selenium, cucumber | Empty catch block swallows a failure |
| `selenium-implicit-plus-explicit-wait` | ⚠ warning | selenium, cucumber | implicitlyWait mixed with WebDriverWait in one file: timeouts add up unpredictably |
| `selenium-no-assertion` | ⚠ warning | selenium, cucumber | JUnit/TestNG @Test or Cucumber @Then with no assertion and no fail-on-timeout wait (page-object-only calls are noted separately) |
| `selenium-tautological-assertion` | ✗ critical | selenium, cucumber | assertTrue(true), assertFalse(false), assertEquals(x, x): can never fail |
| `selenium-thread-sleep` | ⚠ warning | selenium, cucumber | Thread.sleep() in tests, steps or page objects instead of WebDriverWait |
| `snapshot-only` | ℹ info | playwright | All assertions are snapshots — intent hidden, regressions silent |
| `status-only-success` | ⚠ warning | playwright, cypress, vitest, jest | API test asserts only a 2xx status — returned/changed data never verified |
| `swallowed-error` | ✗ critical | playwright, cypress, vitest, jest | Empty catch block or .catch(() => {}) silences failures |
| `tautological-assertion` | ✗ critical | playwright, cypress, vitest, jest | Assertion that can never fail (expect(true).toBe(true)) |
| `vacuous-loop-assertion` | ⚠ warning | playwright, cypress, vitest, jest | Assertions inside a loop over a list never checked for emptiness |
| `weak-assertion-only` | ⚠ warning | playwright, vitest, jest | Only toBeDefined / toBeTruthy assertions: nothing about the value is verified |

## Security hygiene in test code

| Rule | Severity | Frameworks | What it catches |
| --- | --- | --- | --- |
| `hardcoded-secret` | ✗ critical | playwright, karate, cucumber, cypress, vitest, jest, selenium | API key / token / password literal in test code |
| `insecure-http` | ℹ info | playwright, karate, cucumber, cypress, vitest, jest, selenium | Plain http:// to a non-local host |
| `karate-hardcoded-auth-token` | ✗ critical | karate, cucumber | Bearer JWT / API key literal in step |
| `karate-hardcoded-localhost-url` | ⚠ warning | karate, cucumber | http://localhost in step — move to karate-config.js |
| `production-target` | ✗ critical | playwright, karate, cucumber, cypress, vitest, jest, selenium | Test references a production domain (configured in .testpulse/config.json) |
| `real-looking-pii` | ⚠ warning | playwright, karate, cucumber, cypress, vitest, jest, selenium | Valid card (Luhn) / IBAN / PESEL / non-reserved e-mail in test data |
| `secret-in-test-output` | ⚠ warning | playwright, karate, cucumber, cypress, vitest, jest, selenium | Token / credential printed to test output |
| `tls-verification-disabled` | ⚠ warning | playwright, karate, cucumber, cypress, vitest, jest, selenium | TLS certificate verification turned off |

## Tests of LLM-backed apps

| Rule | Severity | Frameworks | What it catches |
| --- | --- | --- | --- |
| `eval-without-baseline` | ⚠ warning | playwright, karate, cucumber, cypress, vitest, jest, selenium | Eval score checked only for existence / > 0 — no baseline |
| `nondeterministic-exact-match` | ⚠ warning | playwright, karate, cucumber, cypress, vitest, jest, selenium | Exact string match on LLM output — flaky by nature |

## Not rules, but commands

`rules` (list registered static rules), `security-coverage` (OpenAPI × tests matrix, SARIF, diff & scaffolding), `mcp` (built-in stdio MCP server), `baseline` (ratchet mode), `init`, `ai-coverage` (OWASP LLM test coverage), `audit-mcp` and `judge` are separate commands, documented in [docs/CLI.md](CLI.md) and [docs/MCP.md](MCP.md).

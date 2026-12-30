# Rule validation on public repos

Run on 2026-11-19 with `testpulse <dir> --format json`, static analysis only (nothing from these repos was executed).

| Repo (test dir) | Files analysed |
| --- | --- |
| RocketChat/Rocket.Chat `apps/meteor/tests/e2e` | 174 |
| grafana/grafana `e2e-playwright` | 248 |
| apache/superset `superset-frontend/playwright` | 43 |
| supabase/supabase `e2e` | 35 |
| karatelabs/karate `karate-demo`, `karate-core/src/test` | 102 |
| **Total** | **602** |

## What the first pass found

Hits per new rule on the first run, how many of a sample looked wrong, and what was changed. Labelling was done by one
reviewer (an AI assistant) reading sampled hits with surrounding code; there is no second labeller and no ground truth.

| Rule | First run | Verdict on sample | Fix | After |
| --- | --- | --- | --- | --- |
| `no-assertion` | 103 | mostly wrong: `expect.poll`/`expect.soft` missed (a regression introduced by the AST rewrite), assertions inside page-object helpers | root-identifier matching, helper-name detection; warning (not critical) when the test only calls project helpers | 41, all warning |
| `happy-path-only` | 218 | wrong: UI e2e flows are legitimately positive | only API-style files, with asserted responses, none negative | 0 |
| `name-body-mismatch` | 85 | wrong: "should not show X" with `.not.toBeVisible()` is a valid negative test; also the test name itself satisfied the check | strong API error cues only, and only when a 2xx status is what gets asserted | 0 |
| `swallowed-error` | 13 | wrong: best-effort cleanup, commented intent | skip commented catches and cleanup calls; critical only around `expect` | 0 |
| `weak-assertion-only` | 6 | 5 wrong (`toBeNull`/`toBeUndefined` assert absence); 1 real (`expect(locator).toBeDefined()` always passes) | only `toBeDefined`/`toBeTruthy`; skip tests with helper or negative assertions | 1 (the real one) |
| `real-looking-pii` | 20 | wrong: phone numbers and timestamps passing PESEL/Luhn by chance, placeholder e-mails | PESEL date check + token boundaries, card IIN prefixes and 15-16 digits, free-mail providers only | 0 |
| `insecure-http` | 52 | mostly wrong: licence headers in comments | skip comments and documentation hosts | 9 (info; mock/placeholder hosts, still noisy) |
| `hardcoded-secret` | 1 | wrong: a local test-user password | skip values containing test/dummy/demo… | 0 |
| `tls-verification-disabled` | 3 | correct but intentional (Karate's own SSL tests) | none | 3 |
| `commented-out-assertion` | 2 | correct | none | 2 |
| `copy-paste-variant` | 2 | borderline | none | 2 |
| `tautological-assertion`, `snapshot-only`, `secret-in-test-output`, `production-target`, `nondeterministic-exact-match`, `eval-without-baseline` | 0 | n/a | none | 0 |

## Read this before quoting the numbers

- The rules were tuned on the same 602 files they were then re-measured on. The "after" column describes fit to this sample, not
  expected performance on new code.
- These are mature, human-written suites. A low hit rate there is expected and says nothing about recall on AI-generated tests,
  which is what the product targets. Measuring that needs a corpus of AI-generated tests with labelled problems.
- Several rules (`tautological-assertion`, `snapshot-only`, the LLM-app rules) matched nothing here, so they are validated only on the
  synthetic fixtures in `packages/cli/test/corpus/`.
- Rules that depend on the keyword/heuristic layer (`ai-coverage`, `audit-mcp` poisoning patterns) were not run on real projects or servers.

## AI-generated tests with independent labels

Three small OpenAPI specs (`bookings`, `bookstore`, `users`) and, later, two more (`inventory`, `tickets`) were given to fresh AI
sub-agents that had never seen Testpulse's rules, with natural prompts ("write Playwright API tests", "write Karate tests",
"quickly write some tests"). A separate fresh agent, given only the tests, the specs and a fixed rubric, labelled every test as
slop or fine and named the problem. Labels are in `packages/cli/test/corpus/ai-generated/labels*.json`; reproduce with
`node eval.mjs [labels-file]` (set `EXCLUDE=...` to drop rules from the comparison).

| Set | Tests | Slop | What the generators produced |
| --- | --- | --- | --- |
| `bookings`, `bookstore`, `users` | 53 | 6 | decent tests; every slop case was "shallow": 2xx status asserted, data never checked |
| `holdout/inventory`, `holdout/tickets` | 67 | 1 | thorough prompt, better tests; one loop that passes on an empty list |

### Result history (read the order carefully)

1. **First run on set 1, before any new rule:** precision 13%, recall 33%. The existing rules only caught 2 of 6 slop tests,
   by accident (a `hardcoded-secret` hit on a test password), and none of the "shallow" pattern.
2. I added `status-only-success` / `karate-status-only-success` and relaxed `karate-hardcoded-uuid` (ids in `path`/`url`, nil UUIDs)
   and `hardcoded-secret` (passphrase-like fixture values). Set 1 is now **in-sample**: 100% recall, precision 50%
   (100% when the `*-duplicate` maintainability hints are excluded).
3. **Held-out set 2, before any change:** the new rules gave 7 false positives and the one real slop case was missed
   (precision 0%, recall 0%). Two causes: a real logic bug (a test that also asserts a 409 was still flagged as "status only")
   and "accepts boundary value" tests where the status is the behaviour.
4. I fixed those and added `vacuous-loop-assertion` for the missed case. Set 2 is therefore **no longer out-of-sample**:
   recall 100% on a single slop test, precision 13% (50% without the `*-duplicate` hints).
5. **In `v0.6.1`, `karate-data-variation-duplicate` was changed to `info` and `defaultOff: true`** (opt-in via
   `.testpulse/config.json`) and `eval.mjs` was fixed to key findings by `file#name#line` (matching `regression.test.ts`,
   preventing inflation when multiple tests in one file share a title). With default rules enabled, set 1 measures
   **precision 100%, recall 100% (TP 6, FP 0, FN 0, TN 47)** and set 2 measures **precision 50%, recall 100% (TP 1, FP 1,
   FN 0, TN 65)** — the single remaining false positive is `holdout/inventory/tests/items.spec.ts:41`
   (`"lowStock=false returns 200"`, flagged by `status-only-success`). Both sets remain **in-sample** and small (7 slop tests total).

### What this does and does not show

- Modern AI-written API tests are not full of tautologies or swallowed errors. In these 120 tests the only slop was
  status-only assertions and one vacuous loop. The "AI slop" rules from phase 1 fired on none of them.
- 7 slop labels in total is far too few for percentages to mean much. Treat the numbers as a regression check, not a benchmark.
- Labels come from an AI reviewer, not a human. Review `labels*.json` before quoting anything.
- A genuinely out-of-sample number needs a third, untouched set generated and labelled after the rules are frozen.
- The single remaining default-on false positive across all 120 tests is `status-only-success` on `items.spec.ts:41`
  (`"lowStock=false returns 200"`, where the test title promises only a 200 status); `karate-data-variation-duplicate` is now opt-in (`defaultOff: true`).

## Security coverage on the AI-generated projects

`testpulse security-coverage` against the five generated projects and their specs (after the fixes below):

| Project | Framework | Security coverage |
| --- | --- | --- |
| bookings | Playwright | 50% (5/10) |
| bookstore | Karate | 63% (10/16) |
| users ("quick" prompt) | Playwright | 25% (3/12) |
| holdout/inventory | Playwright | 83% (10/12) |
| holdout/tickets | Karate | 67% (10/15) |

The generators wrote correct happy-path tests and a fair number of 401/403 tests, but most BOLA/IDOR ("another user's resource") and
input-validation tests are missing. Specs were written by hand for this exercise, so this says how thoroughly AI tests cover
*these* specs, not how any real API fares.

The first run of this table was wrong. Spot-checking three matrix claims against the test sources showed that Karate paths with
variables (`path 'tickets', ticketId, 'comments'`) were not extracted, producing false gaps (tickets showed 19%, bookstore 26%).
Fixed; also path-parameter-only constraints no longer count as "input validation" for GET/DELETE. Later, supporting template-literal
test titles in Playwright (`test(\`returns 400 for ${label}\`, ...)`) recovered two previously dropped invalid-input suites in
`holdout/inventory` (`POST /items` and `POST /movements`), moving it from 62% (8/13) to 77% (10/13). Only three original claims were
spot-checked, so the matrix is not verified beyond that. In `v0.6.1`, excluding `DELETE` from `WRITE_VERBS` input-validation checks removed inapplicable `DELETE` input checks, moving `bookings` from 45% (5/11) to 50% (5/10), `bookstore` from 59% (10/17) to 63% (10/16), and `holdout/inventory` from 77% (10/13) to 83% (10/12).

## Selenium (Java): early, thin evidence

Five rules for JUnit/TestNG tests, Cucumber steps and Page Objects (`selenium-no-assertion`, `selenium-thread-sleep`,
`selenium-empty-catch`, `selenium-tautological-assertion`, `selenium-implicit-plus-explicit-wait`) were run on 14 public repositories:
Selenium's own tests, the documentation examples, cucumber-jvm and eleven small tutorial or template frameworks (about 360 Java files and
about 570 application-style tests). Most of those are tutorials, not company suites, so the numbers say how the rules behave on typical
Page Object code, not how a real suite looks.

- `Thread.sleep` was the most consistent signal: in 20 of 357 Java files of the framework repos, in 9 of 11 repositories.
- Hand review changed the rules three times: commented-out `Thread.sleep` is ignored, an empty `catch` that carries a comment or a variable
  named `ignore` is deliberate, and a `@Then` step that throws on purpose or whose name says "does not throw" is not missing an assertion.
- `selenium-no-assertion` still fires on "does it start without crashing" tests in Selenium's own suite and on documentation snippets; it
  is a `warning` for that reason and never `critical`.
- Parsing is regex plus brace matching on source with comments and strings blanked out, not a full Java parser. Unusual formatting can
  be missed.
- Not measured: precision on a large company suite, and any Page Object convention outside these repositories.
- After this run the rule gained cross-file resolution of page-object methods and a small labelled fixture corpus
  (`packages/cli/test/corpus/selenium`, written for this project). The 14-repository numbers above were measured before that change and
  have not been re-measured.

## Large Playwright applications: n8n, mattermost, immich, cal.com (November 2026)

Run on four open-source applications with Playwright or vitest suites (about 1,200 test files). The critical findings were reviewed by hand
before anything else, and almost all of them were false alarms:

| Rule | Reported | After the fix | What was wrong |
| --- | --- | --- | --- |
| `missing-await` | 120 | 5 (all confirmed) | Promises stored in a variable or in `Promise.all` were treated as dropped; synchronous DOM calls in jsdom tests looked like Playwright calls |
| `hardcoded-secret` | 51 | 1 | Obvious stand-ins (`1234567890`, `xoxb-fake-token-for-testing`, `not-used`, `TEST_KEY` in a one-line PEM) were reported as critical |

Both rules were first written against small samples, which shows how little a few hundred test files say about precision. These are also
hand-reviewed samples of a few findings per rule, not exhaustive checks: what the rules now miss (for example `button.click()` on a locator
stored in a variable) was not measured. The remaining n8n finding is a multi-line PEM that its own comment calls a mock; a line-based scan
cannot tell.

### Second pass on the same repositories (mattermost, cal.com)

After the first fixes the largest remaining rules were reviewed on mattermost (about 450 files) and cal.com (76 files once `*.e2e.ts` files were
recognised). Findings per rule, before and after:

| Rule | mattermost | cal.com | What changed |
| --- | --- | --- | --- |
| `no-css-selector` | 876 → 532 | 555 → 134 | `#id` and `[data-testid]`-style hooks are no longer reported |
| `playwright-conditional-in-test` | 147 → 66 | 25 → 5 | guard clauses and `test.skip` conditions excluded |
| `swallowed-error` | 89 → 15 | 2 → 2 | commented and `DELETE` cleanup catches excluded |
| `no-assertion` | 30 → 12 | 3 → 3 | page-object matchers count as assertions |
| `playwright-hardcoded-timeout` | 144 → 0 | – | off by default |
| `no-hard-wait` | 163 → 163 | 15 → 15 | unchanged: these are real `waitForTimeout` calls |

Only a handful of findings per rule were read by hand, so the reduction shows the rules got quieter, not that what is left is all correct.
`no-hard-wait` is the largest finding on real suites (163 in mattermost). It was `critical`; it is now a `warning`, because a fixed pause
slows and destabilises a test but does not make it pass without verifying anything, which is what a blocking finding should mean. One of my own fixes briefly broke the labelled corpus (page-object matcher names also matched `expect(x).toBeDefined()`),
which the regression tests caught; the fix is scoped to chains that do not start at `expect`.

## `v0.6.0` additions: synthetic fixture validation (not yet re-measured on public suites)

The `v0.6.0` additions expand framework coverage and precision on TypeScript/JavaScript and Java suites:

- **Framework parsers (`packages/cli/test/unit/r1-frameworks.test.ts`):** Vitest/Jest API (`supertest`, `fetch`, `axios`, `ky`) with comment/string-safe HTTP detection so plain unit tests are skipped by default; Cypress (`no-hard-wait` excluding `cy.wait('@alias')`, `no-assertion`, `status-only-success` excluding `cy.visit` UI setup, and `cy.request` security-coverage extraction); and REST Assured (Java) endpoint extraction excluding Mockito `BDDMockito.given(...)`.
- **Cross-file TS/JS Page Object resolution (`packages/cli/test/unit/r2-precision.test.ts`):** Light AST index (`ts-project.ts`) with cycle protection, per-branch backtracking for diamond call graphs, a depth limit of 6, `this.*` receiver binding, and a conservative `'unknown'` tie-break when untyped fixture receivers match conflicting method names across classes. Suppresses `no-assertion` and `status-only-success` when real assertions live in Page Object methods while catching no-op `verify*()` helpers.
- **`broad-status-assertion` (`warning`, enabled by default):** Flags ranges like `< 500` or `<= 400` and mixed 2xx/4xx/5xx sets (`[200, 404]`), while excluding homogeneous 2xx sets (`[200, 201]`), homogeneous 4xx sets (`[400, 422]`), strict `< 300` / `< 400` bounds, non-status subjects (`duration`), and negated `.not` assertions.
- **`overmocked-e2e` (`warning`, enabled by default):** Scoped strictly to Playwright tests with a single static 2xx `page.route()` / `context.route()` `fulfill()` and zero request verification (`route.request()`, `waitForRequest()`), zero error simulation (`>= 400`, `route.abort()`), zero interactive UI actions beyond `goto()`, and zero Page Object / real API calls.

These `v0.6.0` rules and parsers are validated on dedicated true-positive and anti-false-positive unit tests while holding all existing `regression.test.ts` (120 labelled AI-generated tests), `precision-2026-11.test.ts`, and `selenium-corpus.test.ts` regression gates steady. Precision on a fresh sample of large public Cypress, Vitest, and REST Assured repositories has not yet been measured.

## `v0.6.1` precision & completeness hardening (synthetic fixtures + 120-test corpus)

- **Critical false-positive fixes (`packages/cli/test/unit/rules-completeness-v061.test.ts`, `mcp-audit.test.ts`):** `missing-await` now treats `.fill()` as DOM/JS-ambiguous and requires a Playwright receiver chain on `this.*`; `karate-hardcoded-auth-token` shares `isPlaceholderCredential()` (including decoded `Basic <base64>` placeholder filtering) with `security-hygiene.ts`; `security-hygiene.ts` skips pure comment lines across all 6 rules, parses URL hostnames for exact vs `*.wildcard` matching in `production-target`, and skips plain-literal logs in `secret-in-test-output`; `ai-app.ts` replaces bare `completions?` with explicit LLM API signals, exempts `toBeLessThanOrEqual(1)` when paired with a positive numeric floor, and covers Chai/Karate/Java assertions; `mcp/audit.ts` requires adversarial cues for tool-call-shaping poisoning patterns and respects `readOnlyHint: true` on non-contradictory `query_*` / `evaluate_*` tools.
- **56/56 rule execution coverage & registry parity:** Every rule in `RULE_REGISTRY` (56/56) now has bad + good execution tests and verified parser framework wiring. Precision of these `v0.6.1` rule refinements on a fresh sample of external public repositories has not yet been re-measured.

## `v0.6.2` precision & hardening (synthetic fixtures + 120-test corpus)

- **Skipped-suite fail-open & false-positive hardening (`packages/cli/test/unit/v062-*.test.ts`):** Shared active-test walking (`walkActiveTests` / `countTestsInAst`) and Java class/method disable propagation ensure skipped suites (`test.describe.skip`, `xdescribe`, `describe.todo`, `context.skip`, `@Disabled class`) emit zero endpoints, test counts, or issues. Fixed `critical` false positives in Cypress (`cy.contains`, Testing Library `cy.findBy*`/`cy.findAllBy*`, custom commands), Java/Selenium (`selenium-tautological-assertion` on masked source, Unicode identifiers, `\"` in text blocks, AssertJ/3-arg `assertEquals`), `missing-await` (`DOM_AMBIGUOUS`), `swallowed-error` (AST call checks), `security-hygiene` (password-policy fixtures, multi-line stub PEMs, UI/config identifiers, `alice`/`bob`/`charlie` placeholders), `copy-paste-variant` (preserving 3-digit HTTP statuses), and `ai-app` / `audit-mcp` heuristics.
- **Validation scope (honest disclosure):** All `v0.6.2` parser, rule, security-coverage, and ReDoS changes are validated on synthetic true-positive, anti-false-positive, and hostile-input fixtures while holding the 120-test labelled AI-generated corpus (`regression.test.ts`), `precision-2026-11.test.ts`, and `selenium-corpus.test.ts` gates steady. Precision and recall on a fresh sample of external public repositories have not yet been re-measured.


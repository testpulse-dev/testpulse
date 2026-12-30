# Changelog

## [0.6.2] — 2026-12-30

Post-v0.6.1 adversarial hardening, parser accuracy & fail-open closures, critical false-positive fixes, CLI DX gates, packaging consumer verification, and API/Action/Web defense-in-depth.

### Security
- **Quadratic ReDoS fixes (`karate-project.ts`, `copy-paste-variant.ts`)**: Bounded path expression length (`2048`) and anchored leading-quantifier regexes with negative lookbehinds in `normalisePathLiteral()` and `normalizeName()` (`3,383 ms → <10 ms` on 60 KB inputs); added a systemic anti-ReDoS timing gate across parsers and rules.
- **Endpoint & scenario secret redaction across CLI & API (`analyzer.ts`, `apps/api/src/cli-modules.ts`, `scan-report.ts`, `routes/runs.ts`, `routes/docs.ts`)**: Redacted `endpoints[].path` and `endpoints[].scenarioName` on both Karate and parser endpoints in `analyzeDirectory()` (normal and `endpointsOnly` modes) and defensively in API `summarizeScan()`, `POST /api/runs` (including `scenarioResults` `suite`, `name`, `classname`, `failureMessage`, and `failureDetail`), and `POST /docs` (`contentText`, `chunks[].heading`, `chunks[].text`); centralized all `testpulse/*` imports strictly inside `apps/api/src/cli-modules.ts`.
- **API gap-analysis prompt isolation, OOM caps, TOCTOU & doc ownership (`apps/api/src/routes/gaps.ts`, `docs.ts`, `scan.ts`)**: Parameterized `buildGapSystemPrompt(nonce)` and `buildCodebaseSystemPrompt(nonce)` with the exact per-call random nonce and replaced the quadratic marker loop with a single-pass O(N) `stripBoundaryMarkers`; added a `2 MiB` aggregate UTF-8 byte cap on `docsSchema`, wrapped `MAX_PROJECT_DOCS` (`500`) enforcement + upsert in a Postgres transaction with `pg_advisory_xact_lock(hashtext(projectId))`, tagged default admin uploads as `source: 'admin'`, prioritized `ADMIN_OWNED_DOC_SOURCES` first in `buildGapDocsQuery` with `MAX_GAP_DOCS = 50` (2,000 chunks, 10 MiB text), precomputed lowercased doc chunk text once and filtered `blockedPaths` before matching in `gap-analyze`, and enforced `maxFiles: 20_000` in server-side `POST /scan` via `walkFiles()`.
- **CLI & MCP resource bounds (`openapi.ts`, `judge/index.ts`, `utils/redact.ts`, `mcp/server.ts`, `mcp/audit.ts`)**: Enforced `!st.isFile()` FIFO guards before reading OpenAPI specs and judge files; expanded `redactSecrets()` for single-token URL credentials (`https://<token>@host`) and PGP private keys; broke out of single-chunk promise flooding in `mcp/server.ts` at `MAX_PENDING_REQUESTS`; capped `normaliseTools` in `mcp/audit.ts` at 2,000 tools.
- **GitHub Action supply-chain, fail-closed parse gate & container hardening (`action.yml`, `action/run.mjs`, `.github/workflows/dogfood.yml`, `Dockerfile`, `.dockerignore`, `docker-compose.demo.yml`)**: Pinned default `testpulse-version` to exact `0.6.2` (with `dogfood.yml` `published-action` passing `testpulse-version: latest`); passed `--registry=https://registry.npmjs.org` and `--userconfig=<devNull>` to `npm install`; failed closed (`exitCode = 1`) when 100% of analysed test files fail to parse even under default inputs; added `redirect: 'error'` on `upsertComment` requests carrying `GITHUB_TOKEN`; excluded nested `**/.env` in `.dockerignore`, made runtime app files root-owned read-only in `Dockerfile`, and bounded `/tmp` tmpfs (`size=128m,noexec,nosuid,nodev`) in `docker-compose.demo.yml`.

### Fixed
- **Skipped-suite fail-open across 5 parsers (`ts-ast-utils.ts`, `playwright.ts`, `playwright-api.ts`, `playwright-model.ts`, `cypress.ts`, `vitest-api.ts`, `no-assertion.ts`, `java-model.ts`, `rest-assured.ts`, `selenium-java.ts`, `test-count.ts`)**: Added shared `walkActiveTests` / `countTestsInAst` and `isJavaMethodDisabled` (propagating class-level `@Disabled` / `@Ignore` / `@Test(enabled = false)`) so skipped suites (`test.describe.skip`, `xdescribe`, `describe.todo`, `context.skip`, `@Disabled class`) produce `0` endpoints, `0` testCount, and `0` quality issues.
- **Framework detection & Vitest/Jest HTTP extraction (`analyzer.ts`, `vitest-http.ts`, `vitest-api.ts`)**: Detected Jest/Vitest-globals API tests (`fetch`/`axios`/`ky`) without explicit runner imports and custom-fixture Playwright tests (`*.e2e.ts` / `*.test.ts`); stopped misclassifying plain Jest/Vitest `.spec.ts` unit tests as Playwright; supported `const api = request(app)`, `beforeAll`/`beforeEach` client assignments, `axios.create({ baseURL })` / `ky.create({ prefixUrl })` path prefixes, `request.agent(app)`, and Supertest `.del()`; split `vitest-api.ts` (`878 → 201 LOC`) into `vitest-http.ts` and shared `http-status-match.ts`.
- **Critical false positives & silent drops**:
  - **Cypress (`cypress.ts`)**: Fixed `critical` `no-assertion` FPs on `cy.contains()`, Testing Library `cy.findBy*`/`cy.findAllBy*`, and custom `cy.*` commands; added `expect(res).to.have.property('status', 401)`, `.should('be.equal', 401)`, and file detection for modifier-chained suites/tests (`describe.only`, `it.only`, `xdescribe`).
  - **Java / Selenium / REST Assured (`java-model.ts`, `selenium-java.ts`, `rest-assured.ts`)**: Added Unicode Java identifier support, `\"` escape handling in `"""..."""` text blocks, and single-entry interleaved `@Disabled public @Test` parsing; switched `selenium-tautological-assertion` to masked source (eliminating string-literal FPs) and added AssertJ/3-arg `assertEquals`; added `RequestSpecification` direct calls, Spring `HttpStatus.*.value()`, and TestNG actual-first `assertEquals`.
  - **Karate / Gherkin (`karate.ts`, `karate-project.ts`, `classify.ts`)**: Added Gherkin 6+ `Rule:`, `Example:`, and `Scenario Template:`; attached `"""` docstrings to steps and incorporated docstring hash into `karate-duplicate-scenario` `exactSig`; added `match [403, 404] contains responseStatus`.
  - **Rules & classification (`missing-await.ts`, `swallowed-error.ts`, `security-hygiene.ts`, `copy-paste-variant.ts`, `commented-out-assertion.ts`, `ai-app.ts`, `ai-app-coverage.ts`, `mcp/audit.ts`, `classify.ts`, `openapi.ts`)**: Expanded `DOM_AMBIGUOUS` in `missing-await`; switched `swallowed-error` critical escalation to AST call checks; exempted password-policy dummy fixtures, multi-line stub PEMs, UI/config identifiers in `secret-in-test-output`, `alice`/`bob`/`charlie` PII placeholders, and fully masked `PASSWORD_ASSIGN`; preserved 3-digit HTTP statuses in `copy-paste-variant`; stripped URL paths before `AUTH_RE` and isolated multi-call auth context; collected `allOf` + `required` without repeated `properties` in OpenAPI; required real assertion signals in `ai-app-coverage`; narrowed `ai-app` `nondeterministic-exact-match` and `mcp/audit` `tool-poisoning` / negated descriptions; added multi-line block comments & Cypress `// cy.*` to `commented-out-assertion`.
  - **Analyzer, SARIF & Playground (`analyzer.ts`, `baseline.ts`, `sarif.ts`, `playground-engine.ts`)**: Anchored `ignoreFiles` to `.testpulse/config.json` root across subdir and single-file scans; aligned local CLI symlink handling in `baseline.ts` with `config.ts`; emitted `file:///D:/...` URIs for cross-drive Windows SARIF paths; populated `issue.category` and redacted `scenarioName` in Playground.
- **Dashboard API & Web surgical fixes (`apps/api`, `apps/web`)**: Aligned `apps/api/src/path-match.ts` ID folding (ObjectId, ULID, prefixed IDs) with CLI `security/coverage.ts`; collapsed duplicate intra-run JUnit rows via shared `perRunScenarioStatusCte` across `scenarios.ts`, `digest.ts`, and `health.ts`; reconciled `demo-acme-bank` seed counts, branch, uncovered `DELETE /bookings/:id` gap parity, `diffScenarioStatuses` health precomputation, Playwright issues, and flaky scenarios; unified `initialViewForSession` & `createRequestScope` in `auth.ts`/`App.tsx`/`AdminView.tsx`, cleared stale state and added `AbortController` + `!project` loading resets in `BranchCompare`/`DigestPanel`/`CoverageView`/`FlakyView`, tracked concurrent deletes via `Set<AbortController>` in `DocsPanel`, and fixed onboarding `--token` snippets.

### Added
- **CLI DX & CI gates (`commands/analyse.ts`, `commands/rules.ts`, `utils/config.ts`)**: Added `--min-score <0-100>` and `--fail-on <critical|warning>` to `analyse`, fail-closed exit `2` when 100% of files fail to parse, zero-arg fallback from `./e2e` to `.`, `testpulse rules [--framework <fw>] [--category <cat>] [--format text|json]` subcommand, and unknown top-level key warnings in `.testpulse/config.json` (allowing `$schema`).
- **Consumer TypeScript gate (`scripts/check-package.mjs`)**: Added strict downstream `tsc --noEmit --skipLibCheck false` compilation of all 6 subpath exports against the packed npm tarball.

## [0.6.1] — 2026-12-29 (unreleased on npm — shipped in 0.6.2)

Comprehensive security hardening, parser and OpenAPI accuracy fixes, dashboard scalability refactors, packaging cleanup, and CI/docs alignment across all workspaces.

### Breaking / Behavioral Security Changes
- **HTTPS-only & no-redirect uploads (`pusher.ts`, `judge/client.ts`)**: `--push`, `ingest-openapi`, `ingest-docs`, `scan-codebase`, and `judge` now require `https://` outside loopback (`localhost` / `127.0.0.1` / `::1`) even without an auth token, and reject HTTP redirects (`redirect: 'error'`).
- **Minimal stdio env allowlist (`mcp/audit.ts`)**: `audit-mcp --stdio` now passes only a minimal safe environment allowlist (`STDIO_ENV_ALLOWLIST`) by default; pass extra variables explicitly with repeatable `--env KEY=VAL`.
- **Fail-closed demo scope (`apps/api/src/gate.ts`)**: `DEMO_READ_ONLY=true` now defaults to `DEMO_PROJECT_SLUG=demo-acme-bank` when unset/blank. Opt into serving all projects explicitly with `DEMO_ALLOW_ALL_PROJECTS=true`.
- **Encryption key required with `ADMIN_PASSWORD` (`apps/api/src/crypto.ts`)**: `ENCRYPTION_KEY` is now required at API startup whenever `ADMIN_PASSWORD` is set in non-test environments (explicit opt-out: `TESTPULSE_ALLOW_PLAINTEXT_SECRETS=true`). Decrypt-only key rotation is supported via `ENCRYPTION_KEY_PREVIOUS`.
- **Stricter admin-only API routes (`apps/api/src/gate.ts`, `routes/mfa.ts`, `routes/docs.ts`, `routes/ignores.ts`)**: `POST /api/admin/mfa/setup` now requires `{ password }` in the request body; `GET /api/admin/mfa/status` now requires an admin session; mutating `/ignores` (`POST`/`DELETE`), `DELETE /docs/:docId`, `POST /gap-analyze`, and writing `[codebase-rules]` / `codebase-scan-extract` documents are restricted to admin sessions (blocked for CI project tokens).
- **Server-side repo scans (`apps/api/src/scan-safety.ts`)**: `POST /scan` now enforces `git >= 2.37` at runtime so `http.curloptResolve` DNS pinning is guaranteed active.
- **Corrupt baseline fails closed (`packages/cli/src/utils/baseline.ts`)**: A corrupt auto-detected `.testpulse/baseline.json` now exits with code `2` (matching `config.json` and `ignores.json`).
- **Scoring caps & parse-error floor (`packages/cli/src/scoring.ts`)**: Stylistic `info` findings now cap at `0.3` weighted density (10-point max penalty) so an info flood never produces score `0` beside grade `A`, and runs where 100% of scanned files fail to parse (`parseError`) score `0/F`.

### Security
- **API auth, MFA & static serving (`apps/api`)**: Non-blocking constant-time HMAC `safeEqual`; atomic Postgres `last_totp_step` replay protection and `mfa_enabled` boolean (`drizzle/0013_v061_mfa_auth.sql`); rate-limited static SPA fallback with cached `index.html` and rate-limited API-only 404 handler (`STATIC_DIR=false`); invisible-Unicode normalization and admin-owned document overwrite protection in `POST /docs`; `Cache-Control: no-store` on `/api/*`; `Dockerfile` ships `git` and `ca-certificates`.
- **CLI confinement, ReDoS & bounds (`packages/cli`)**: `walkFiles` symlink and boundary confinement (`rootBoundary` vs repo-root `fingerprintBase`); fixed ReDoS in `rules/ai-app.ts` (`1,683 ms → 0.26 ms`) and related rule/redaction patterns; added spec-wide OpenAPI `$ref`/DAG visit budgets and file-size caps; bounded `scanCodebase`; expanded secret redaction (`junit.ts`, `pusher.ts`, `coverage.ts`, `tp_`/`tps_` tokens, Slack/Discord webhooks, YAML/query/auth calls).
- **Judge, Gap Analysis & MCP**: Wrapped untrusted inputs in per-call random nonce delimiters with fail-closed `--min-score`; hardened `mcp/server.ts` with byte-counted framing, backpressure, async `merge-base`, and `skipBaseline`/`parseErrors` support.
- **Workflows & Action**: Added `persist-credentials: false` to all `actions/checkout` steps across `ci.yml`, `security.yml`, and `release.yml`; explicitly cleared `TP_LOCAL_CLI: ''` in root `action.yml` so ambient runner environment variables cannot hijack the CLI entrypoint.

### Fixed
- **Rule false-positive reductions (`packages/cli`)**: Fixed `critical` false positives in `missing-await` (`arr.fill(0)`, non-Playwright `this.*`), `karate-hardcoded-auth-token` (placeholder/Basic credentials), `security-hygiene` (comments, `staging.*` subdomain matching, plain-string logs), and `audit-mcp` (`tool-poisoning`, read-only `query_*`).
- **Parsers, OpenAPI & Core (`packages/cli`)**: 100% Playwright & Karate `security-coverage --scaffold` round-trip; lexical scope/order tracking stopping reused-`res` status-stealing in Playwright and Vitest API tests; concise arrow test callbacks `() => expr`; Karate `Background:` + `callonce` + `Examples:` `@ignore` isolation; REST Assured negated Hamcrest `not(...)`, homogeneous status sets (shared with Cypress), and `@And`/`@But`; `ai-app-coverage` skipped-test detection (`test.describe.skip`, `xdescribe`, `test.todo`, Java `@Disabled @ValueSource`); excluded `DELETE` from `WRITE_VERBS` input-validation checks and fixed root `/` `basePath` matching; tightened `karate-excessive-retry-window` `>60s` boundary; subtree-scoped `baseline`/`ignores` for `./e2e` scans; root-anchored multiset baseline fingerprints; strict `config.ts`.
- **Dashboard API & Web (`apps/api`, `apps/web`)**: Split `apps/api/src/routes/runs.ts` (`1,386 → 263 LOC`) into modular routes and services; added SQL aggregations (`LATERAL`, `PERCENTILE_DISC`, `LAG()`), bounded SQL `LIMIT`s, root `/` path matching in `path-match.ts`, and supporting indexes (`drizzle/0014_v061_indexes.sql`); rendered clean CommonMark code spans while escaping prose in `gap-export.ts`; fixed `BranchCompare`, `CoverageView`, `App`, `formatMs`, and `db/seed.ts`.
- **Action, CI & Packaging**: Moved `typescript` to `dependencies` and `mammoth` to `optionalDependencies`; published npm tarball now ships minimal transitive `.d.ts` declarations for the 6 subpath exports (`< 200 kB`); added Biome lint, Node 24, Web tests, and playground freshness checks to CI; enforced 65k comment budget and flushed main outputs on `security-coverage` error in `action/run.mjs`.

### Changed
- Switched `karate-data-variation-duplicate` to `defaultOff: true` (`info`) to eliminate corpus false positives.
- Extracted shared TypeScript AST helpers into `packages/cli/src/parsers/ts-ast-utils.ts`.
- Bumped `packages/cli`, `action.yml`, `action/run.mjs`, `examples/demo-repo/`, SVGs, and docs to `0.6.1` (`~0.6.1` / `@v0.6.1`); updated `docs/VALIDATION.md`, `site/index.html`, and `README.md` security-coverage metrics (`25–83%`) to reflect the `DELETE` input-validation fix; regenerated `docs/RULES.md` and `site/playground/engine.js`.

## [0.6.0] — 2026-12-17

Expanded framework coverage (Vitest/Jest API, Cypress, REST Assured), cross-file TS/JS Page Object & helper resolution, new LLM-pattern rules, standalone HTML & Markdown reporting, non-GitHub CI templates, and a 100% client-side browser Playground.

### Added
- **Vitest / Jest API test analysis (`packages/cli/src/parsers/vitest-api.ts`)**:
  - Automatically detects API test files combining `supertest`, `vitest`, or `@jest/globals` imports with HTTP calls (`supertest`, `fetch`, `axios`, `ky`) while skipping plain unit tests by default unless `scanUnitTests: true` is configured in `.testpulse/config.json`.
  - Feeds extracted HTTP calls into `security-coverage` (401/403/BOLA/input-validation classification) and applies applicable quality rules (`status-only-success`, `no-assertion`, `vacuous-loop-assertion`, `tautological-assertion`, `broad-status-assertion`, `security-hygiene`).
- **Cypress support (`packages/cli/src/parsers/cypress.ts`)**:
  - Detects `*.cy.{ts,tsx,js,jsx}` files and `cy.` usage inside `it()`/`describe()` blocks.
  - Adds dedicated Cypress mappings for `no-hard-wait` (`cy.wait(number)` while excluding `cy.wait('@alias')`), `no-assertion`, `status-only-success` on `cy.request(...)` (with anti-false-positive guards for `cy.visit()` + UI assertions), `broad-status-assertion`, shared quality/hygiene rules, and `cy.request(...)` extraction for `security-coverage`.
- **REST Assured (Java) for `security-coverage` (`packages/cli/src/parsers/rest-assured.ts`, `java-model.ts`)**:
  - Extracts `given()...when().get/post/put/patch/delete(...)` / `.request(...)` and `.then().statusCode(...)` from Java test files into the OpenAPI `security-coverage` matrix while distinguishing REST Assured from `BDDMockito.given(...)`.
- **Cross-file Page Object & helper resolution for TS/JS (`packages/cli/src/parsers/ts-project.ts`)**:
  - Indexes exported Page Object classes, functions, and helper objects with depth limits (`maxDepth = 6`) and cycle-safe backtracking.
  - Integrated into `no-assertion` and `status-only-success` so real assertions inside Page Object methods (e.g., `await loginPage.expectLoggedIn()`) do not trigger false positives, while no-op helpers such as `verifyX()` are still flagged.
- **New LLM-pattern rules (`56` rules total)**:
  - `broad-status-assertion` (`warning`): flags overly broad status checks (e.g., `expect(res.status()).toBeLessThan(500)` or `expect([200, 201, 400, 404]).toContain(res.status())`) that mix 2xx and 4xx codes.
  - `overmocked-e2e` (`warning`): flags Playwright tests where `page.route()` returns a static mock for the sole tested endpoint without verifying the outgoing request or UI logic.
- **Standalone HTML & Markdown reporters (`packages/cli/src/reporter/html.ts`, `markdown.ts`)**:
  - Added `--format html` emitting a single self-contained HTML5 file (inline CSS, zero external CDNs, strict HTML escaping against XSS, safe DOM filtering without `eval`/`innerHTML`, score card, filterable findings with suggestions, and OpenAPI `AUTH | 401 | 403 | BOLA | INPUT` security matrix).
  - Added `--format markdown` for pasting directly into GitLab MR, Azure DevOps PR, or Jira comments.
- **Non-GitHub CI templates (`docs/CI.md`)**:
  - Added ready-to-use GitLab CI (report artifacts + exit-code gate) and Azure DevOps Pipelines templates.
- **Interactive client-side Playground (`site/playground/`, `scripts/build-playground.mjs`)**:
  - Added `/playground/` on `testpulse.app` running 100% in the browser with predefined examples (AI-generated Playwright API test, Karate `.feature`, clean test), live analysis, score/grade output, and findings list while preserving the strict `site/_headers` CSP (zero `eval`, zero inline scripts).

### Changed
- Updated `action.yml`, `action/run.mjs`, `testpulse init`, and documentation defaults to `~0.6.0` / `@v0.6.0`; rebuilt `docs/RULES.md` (`56` rules) and updated `testpulse_list_rules` MCP schema with new framework identifiers.

## [0.5.2] — 2026-12-17

Security hardening resolving all CodeQL code-scanning alerts across the API, GitHub Action, and documentation scripts.

### Security
- **Password comparison (`apps/api/src/limiter.ts`)**: Replaced `createHash('sha256')` in `safeEqual` with `scryptSync` using a fresh per-call 16-byte salt and `timingSafeEqual`, resolving CodeQL `js/insufficient-password-hash` alerts.
- **Markdown cell escaping (`action/run.mjs`, `scripts/gen-rules-doc.mjs`)**: Escaped backslash characters (`\`) before pipe characters (`|`) in Markdown table cells to prevent escaping bypasses, resolving CodeQL `js/incomplete-sanitization` alerts.
- **Test rate-limiting parity (`apps/api/test/demo-mode.test.ts`)**: Registered `@fastify/rate-limit` on the demo-mode gate test app, resolving CodeQL `js/missing-rate-limiting` test alerts.

### Changed
- **Documentation cleanup**: Removed obsolete migration and demo-repo guide files and dead references.

## [0.5.1] — 2026-12-14

Organization migration to `testpulse-dev/testpulse`, public read-only Dashboard demo hosting, showcase demo blueprint, and README/landing visual updates.

### Changed
- **Organization migration (`testpulse-dev/testpulse`)**: Updated repository, SARIF `informationUri`, npm package metadata, GitHub Action author/snippets, CLI `init` template, documentation, and landing page references from the personal GitHub account to `testpulse-dev/testpulse`.

### Added
- **Public read-only Dashboard demo & single-origin hosting**: Added `DEMO_READ_ONLY=true` / `DEMO_PROJECT_SLUG` / `AUTO_SEED=true` read-only mode with fail-closed API gating, single-origin static frontend serving in `apps/api`, and deployment configs for Docker (`Dockerfile`, `docker-compose.demo.yml`), Render (`render.yaml`), and Fly.io (`fly.toml`) (see `docs/DASHBOARD.md`).
- **Showcase demo blueprint (`examples/demo-repo/`)**: Added the Booking & Invoicing OpenAPI + Playwright showcase blueprint powering `testpulse-dev/testpulse-demo` (live PR comments, security coverage matrix, and SARIF code scanning annotations).
- **Landing page & README visual evidence**: Added inline SVG previews (`docs/assets/action-pr-comment.svg`, `docs/assets/security-coverage-scaffold.svg`) and updated `site/index.html` with MCP, onboarding, and live demo links while keeping strict CSP compliance.

## 0.5.0 — 2026-12-14

Built-in MCP server for AI coding agents, OpenAPI `security-coverage` in GitHub Actions / SARIF / diff / scaffold mode, zero-friction onboarding DX (inline suppressions, baseline ratchet mode, `init`, strict CLI argument parsing), and universal OpenAI-compatible LLM support in `judge`.

### Added
- **Built-in MCP server (`testpulse mcp`)**:
  - Zero-dependency stdio JSON-RPC 2.0 MCP server (`packages/cli/src/mcp/server.ts`, `packages/cli/src/commands/mcp.ts`) with clean `stdout` isolation (diagnostics strictly on `stderr`).
  - Exposes three read-only annotated tools (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`): `testpulse_analyze`, `testpulse_security_coverage`, and `testpulse_list_rules`.
  - Enforces workspace root path confinement (blocking `..`, out-of-workspace paths, null bytes, and escaping symlinks), `redactSecrets()` on all output, and per-call time/size limits.
  - Added [docs/MCP.md](docs/MCP.md) with configuration snippets for Claude Code, Cursor, VS Code, and Antigravity.
- **Security coverage SARIF, git-diff mode, deterministic scaffolding, and GitHub Action integration**:
  - Added `--format sarif`, `--output <file>`, `--json-output`, and `--sarif-output` to `testpulse security-coverage`, anchoring each gap to the operation's line in the OpenAPI YAML/JSON spec.
  - Added diff-aware OpenAPI filtering (`--openapi-base <ref>` / `--changed-since <ref>`) to focus on endpoints added or modified against a base git ref.
  - Added deterministic `--scaffold [playwright|karate]` generator producing runnable skeleton tests for missing 401, 403, BOLA/IDOR, and 400/422 input-validation checks.
  - Added `openapi`, `min-security-coverage`, and `fail-on-security-gap` (`critical|warning|none`) inputs and `security-coverage` / `security-gaps` outputs to `action.yml` and `action/run.mjs`, rendering a Markdown security matrix in PR comments and `GITHUB_STEP_SUMMARY` and merging security-coverage SARIF runs when `upload-sarif: true`.
- **Zero-friction DX for legacy repositories**:
  - Added inline suppressions (`// testpulse-disable-next-line <rule>[, <rule>] [-- reason]` for JS/TS/Java and `# testpulse-disable-next-line ...` for Karate/Gherkin), `--no-inline-ignore`, and `requireIgnoreReason: true` in `.testpulse/config.json`.
  - Added baseline / ratchet mode (`testpulse baseline [path]`, `testpulse baseline --prune`, auto-loading `.testpulse/baseline.json`, `--baseline [file]`, `--no-baseline`) separating new findings from non-blocking legacy baseline debt and reporting fixed baseline entries.
  - Added `testpulse init [path] [--baseline] [--force]` to auto-detect test directories and OpenAPI specs, scaffold `.testpulse/config.json`, optionally record an initial baseline, and print a ready-to-paste GitHub Actions workflow.
- **Universal LLM provider & prompt isolation for `judge`**:
  - Added OpenAI-compatible `/v1/chat/completions` support (`TESTPULSE_JUDGE_PROVIDER=openai`, `OPENAI_API_KEY` / `TESTPULSE_JUDGE_API_KEY`, `TESTPULSE_JUDGE_BASE_URL`) for OpenAI, Gemini OpenAI-compat, and local Ollama alongside Anthropic.
  - Wrapped untrusted test/module code in per-call random boundary delimiters referenced in the system prompt and added strict runtime schema validation of judge evaluations.

### Changed
- **CLI architecture & performance**:
  - Modularized subcommands into `packages/cli/src/commands/*.ts` and migrated argument parsing to Node 20's `util.parseArgs` (rejecting unknown flags with exit code `2` instead of treating typos as paths).
  - Added single-pass multi-format output flags (`--json-output`, `--sarif-output`) and optimized `action/run.mjs` to execute the main CLI analysis **once** instead of three times.

## 0.4.2 — 2026-12-14

Security hardening, functional bug fixes, Windows compatibility, and performance improvements across the CLI, dashboard API, web UI, and GitHub Action.

### Security
- **Web dashboard (`apps/web`)**: fixed Bearer session token leakage to cross-origin URLs in `installAuthFetch()` by resolving URLs against `window.location.origin` and requiring exact same-origin `/api/` paths; made fetch patching idempotent.
- **CLI (`packages/cli`)**:
  - Replaced word boundaries (`\b`) in `PROVIDER_SECRET_PATTERNS` with `(?<![A-Za-z0-9_-])` / `(?![A-Za-z0-9_-])` so tokens ending in `-` (Google `AIza...`, Slack, Anthropic, JWT) no longer bypass detection or redaction.
  - Added OpenAI (`sk-proj-`, `sk-svcacct-`), GitLab (`glpat-`), npm (`npm_`), and HuggingFace (`hf_`) secret patterns; made `AUTH_SCHEME` case-insensitive; handled escaped quotes in `QUOTED_ASSIGNMENT` and single `$` / `#` prefixes in `ENV_ASSIGNMENT`.
  - Blocked prototype traversal (`__proto__`, `constructor`, `prototype`) in OpenAPI `$ref` dereferencing; hardened empty/scalar YAML and null path handling.
  - Added `AbortSignal.timeout` to all CLI HTTP uploads and refused sending authentication tokens over unencrypted `http://` to non-loopback hosts.
  - Replaced literal invisible BiDi/zero-width characters in `mcp/audit.ts` with explicit Unicode escapes; added stdio EPIPE handling, 5 MB stdout/HTTP response caps, `SIGTERM` → `SIGKILL` escalation, HTTP(S) protocol validation, and defensive MCP tool shape validation.
- **Dashboard API (`apps/api`)**:
  - Enforced `admin_settings` singleton constraint and atomic `ON CONFLICT` upserts across MFA, projects, docs, ignores, and coverage targets (`drizzle/0012_icy_greymalkin.sql`).
  - Hardened MFA: Zod validation for 6-digit codes, `lastAcceptedStep` updated on `enable` and reset on `disable`, other admin sessions revoked on MFA state changes, and isolated `mfaLimiter` from the public `loginLimiter` global lock.
  - Restricted `POST /api/projects/:slug/codebase-scan` to admin sessions with concurrency locking, Zod body & LLM tool-output validation, and client-disconnect `AbortController` propagation in `gap-analyze` and `codebase-scan`.
  - Hardened repo scans (`SAFE_BRANCH`, `resolveInside` verified before reading JUnit XML, `--filter=blob:limit=5m`, redacted `/tmp` paths in client logs), startup `ENCRYPTION_KEY` hex validation, webhook port `443` enforcement and sanitized error logging, strict API CSP (`default-src 'none'; frame-ancestors 'none'`), `Cache-Control: no-store` on secret/token/session responses, and `touch: false` on `GET /api/admin/session`.
- **GitHub Action & packaging**:
  - Switched `withoutSecrets()` in `action/run.mjs` from a denylist to a strict allowlist of non-secret variables; escaped `%`/`\r`/`\n` in workflow commands; validated `path` against CLI subcommand collisions; removed `shell: true` (`cmd.exe`) execution on Windows in `action/run.mjs` and `scripts/check-package.mjs`.
  - Consolidated `.github/actions/testpulse-local/action.yml` onto `action/run.mjs` via `TP_LOCAL_CLI`.

### Fixed
- **CLI**:
  - Fixed invalid default judge model (`claude-haiku-5-5` → `claude-haiku-4-5-20251001`), removed duplicate `analyzeDirectory` import, added top-level error handling (exit code `2`), restored `console.log` in `finally`, and set `process.exitCode = 2` on failed `ingest-docs` / `scan-codebase` uploads.
  - Added shared `getTestCallback()` supporting Playwright's 3-argument `test(title, { tag, annotation }, fn)` overload across `playwright-model`, `playwright-api`, `no-assertion`, and `playwright-conditional-in-test`.
  - Fixed Karate docstring `"""` parsing (comments and single-line `"""`) and Feature-level `@ignore` filtering in `collectAllEndpoints()`.
  - Rebased `cucumber-java.ts` on `parseJava()`, registered the 3 `cucumber-java-*` rules in `rule-registry.ts`, and eliminated duplicate `Thread.sleep` reporting between `cucumber-java.ts` and `selenium-java.ts`.
  - Handled `.not` negation in `tautological-assertion.ts` and `playwright-model.ts`; matched `// await expect(...)` in `commented-out-assertion.ts`; replaced non-existent Playwright `test.each(...)` suggestion in `copy-paste-variant.ts` with `for (const ... of ...)`.
  - Fixed `**` glob replacement bug and Windows path handling via a shared ReDoS-free glob matcher (`utils/glob.ts`); switched `junit.ts`, `codebase.ts`, and `docs.ts` to `lstat()` with size caps and `.git`/`node_modules` skipping; preserved direct `<testcase>` elements alongside nested `<testsuite>` in JUnit XML; passed real `package.json` version and percent-encoded URIs in SARIF reports.
  - Normalized OpenAPI trailing slashes and fixed optional auth (`security: [{}, { bearerAuth: [] }]` → `secured: false`).
- **Dashboard API & Web**:
  - Added secondary DB indexes and unique constraints; replaced 4 N+1 `scenario_runs` lookup loops with a single indexed `EXISTS` query; chunked `inArray` in `GET /api/runs/:id`; bounded history queries; added `pool.on('error')` and graceful `SIGINT`/`SIGTERM` shutdown; made `apps/api` test runner cross-platform.
  - Fixed stuck loading states in `LoginGate` / `MfaSetupPanel`, added 6-digit MFA validation and a Back button on login MFA step, URL-encoded project slugs and guarded JSON parsing in `RepoScanPanel` / `api.ts`, added `AbortController` + request-ID guards in `AdminView.loadTokens()`, cleared dashboard state on project deletion / logout / empty slug, fixed null `healthDelta` in `BranchCompare` and negative deltas in `formatMs`, and added `typecheck` + unit tests to `apps/web`.
- **Action & docs**:
  - Added `GITHUB_API_URL` and `Link`-header pagination for PR comments; updated `scripts/gen-rules-doc.mjs` for v2 density scoring, pipe escaping, and rule-count assertions; regenerated `docs/RULES.md` (54 rules); cleaned up `.testpulse/ignores.json`, `README.md`, `SECURITY.md`, `docs/SECURITY.md`, and removed unused `turbo`.

### Performance
- Eliminated duplicate file parsing in `analyzer.ts` and `test-count.ts` (Playwright AST, Karate features, and Java files are now each parsed once per file; Playwright test counting uses the AST directly).
- Made `mammoth` a lazy dynamic import inside `parseDocx()`.

## 0.4.1 — 2026-12-08

Security and accuracy fixes for the CLI, the GitHub Action and the self-hosted dashboard.

**Before upgrading:** the quality gate may now fail where it passed before. It detects more credentials, reports `test.describe.only`, and analyses `.tsx`/`.jsx` specs that were silently skipped. The Action's default `~0.4.0` picks up this version automatically; the fixes to the Action itself need `@v0.4.1`.

### Security — update self-hosted servers
- **Authentication bypass fixed.** The API authorized requests by their raw URL while the router decodes it, so anonymous callers could read and change project data, and project tokens could reach some admin-only routes. `PATCH /api/projects/:slug` also returned the stored repository token and Slack webhook (encrypted when `ENCRYPTION_KEY` is set, otherwise in clear). If untrusted people could reach the server: update, check that the configured webhook is yours, and without `ENCRYPTION_KEY` replace the repository token and webhook. Project API tokens were not exposed.
- Client-supplied path globs could block the server (ReDoS); `X-Forwarded-For` could evade rate limits with `TRUST_PROXY=true` (it now means one proxy, or give the number); a project token could delete other projects' documents; MFA codes could be guessed without limit by a signed-in session; tighter SSRF, repository path, stored-secret and Slack handling.
- LLM spend is capped per request and `forceRefresh` needs an admin session.

### Security — CLI and Action
- `karate-hardcoded-auth-token` printed the credential it found. If it ran on real credentials, rotate them and remove old CI logs and PR comments.
- Wider credential redaction, applied to every finding message and to `scan-codebase` and `ingest-docs` uploads. Basic auth, quoted JSON keys and typed declarations are now detected.
- `judge` follows imports only inside the git repository; its cache moved to the user cache directory (`TESTPULSE_CACHE_DIR`).
- The Action no longer lets analysed code issue workflow commands.

### Fixed
- Quality gate: `--changed-since` with non-ASCII names or symlinks, `test.describe.only`, JSX specs, unparsable files counted as clean, truncated piped output, SARIF not uploaded on failure.
- `node_modules` and build output are no longer analysed. A `.testpulse` directory counts only if it holds `config.json` or `ignores.json`.
- `security-coverage` no longer drops repeated calls or treats a leading base URL variable as a path segment.
- Dashboard: coverage path matching (extra prefixes other than `/api`, `/rest`, `/vN` now need `COVERAGE_BASE_PATHS`), repository scan score, atomic run storage, p95, history limited to the latest `HISTORY_RUN_LIMIT` runs, per-project panel state, repository and webhook settings.

## 0.4.0 — 2026-11-27

Fewer false alarms on large real suites, a score that means something on them, and early Selenium support.

### Score (breaking change)
- **Score formula changed (version 2).** The score is now a density, `100 × (1 − weight / tests / 3)` with weights 10 / 3 / 1 for critical / warning / info and at least 10 tests, instead of `100 − 10·critical − 3·others`, which was 0 for any suite with more than about 34 findings (12 of 18 real repositories scored 0). The report adds a grade (A–F, a critical caps it at B), the share of clean files, the number of tests analysed and findings per 100 tests; JSON gets `grade`, `scoreVersion`, `tests`, `cleanFilesPercent`, `findingsPer100Tests`. Exit code on critical issues is unchanged. Scores from before and after are not comparable (`min-score` thresholds and dashboard history may need adjusting). See docs/CONFIG.md.

### Selenium (Java), new and early
- Selenium (Java), early: JUnit/TestNG `@Test` methods, Cucumber step definitions and Page Objects get five rules (`selenium-no-assertion`, `selenium-thread-sleep`, `selenium-empty-catch`, `selenium-tautological-assertion`, `selenium-implicit-plus-explicit-wait`). No full Java parser: regex plus brace matching on source with comments and strings blanked. Validated on 14 public repositories; see docs/VALIDATION.md for what that does and does not show.
- `selenium-no-assertion` now resolves page-object and step-helper methods across files: a test that calls a project method which asserts (directly or through other project methods) is fine, and a `verifyX()` that only reads the page no longer counts as an assertion just because of its name. Methods defined outside the scanned sources keep the name-based trust. Labelled fixtures in `packages/cli/test/corpus/selenium` guard the rules.

### Playwright
- Playwright files are now also recognised when they import `@playwright/test`, whatever the suffix (`*.e2e.ts`, `*.test.ts`, `*.spec.js`); unit tests with the same suffix (vitest, jest) stay out. cal.com went from 18 to 76 analysed files.
- `missing-await` (critical) now reports only a Playwright call whose result is thrown away. A promise that is assigned (`const p = page.waitForResponse(..)`), grouped in `Promise.all`, returned or voided is consumed, and DOM methods that are synchronous in jsdom unit tests (`el?.click()`, `input.focus()`, `getAttribute`) are reported only when the receiver is clearly Playwright (`page`, a locator chain, `this.` in a page object). Trade-off: a locator held in a plain variable (`button.click()`) is no longer reported. On mattermost, n8n and immich this took 120 findings to 5; the 5 left were confirmed missing awaits.
- `no-hard-wait` (`page.waitForTimeout()`) is now a `warning` instead of `critical`: it is the most frequent finding on real suites (163 in mattermost) and a fixed pause makes a test slow and flaky, not vacuous. It no longer fails the build by default.
- `no-assertion` and the other helper-aware rules count page-object matchers (`post.toBeVisible()`, `toContainText()`) as assertions; an `expect(...)` chain keeps its normal meaning.
- `playwright-conditional-in-test`: guard clauses (`if (!x) throw …`) and Playwright's conditional skips (`if (c) test.skip()`) are no longer branching test logic.
- `swallowed-error`: an empty `catch {}` followed by a comment on the same line (`// eslint-disable-line no-empty`) and `.catch(() => {})` on a `method: 'DELETE'` request are treated as deliberate cleanup.
- `no-css-selector`: a lone `#id` or a single test-hook attribute (`[data-testid=…]`, `[role=…]`, `[aria-label=…]`) is a stable hook, not a brittle selector. Class and structural selectors are still reported.
- `playwright-hardcoded-timeout` is now off by default (144 findings on mattermost, 23 on n8n, none checked as a defect; long end-to-end flows legitimately need `test.setTimeout`). Enable it with `"playwright-hardcoded-timeout": {}` in `.testpulse/config.json`.

### Karate
- `karate-no-assertion`: critical only when a scenario sends an HTTP request and checks nothing. Scenarios that only call unresolved helpers, only drive the browser, send no request, or sit in setup/helper files (`init`, `util`, `reusable`, `common`, …) are now warnings; mock-server scenarios are skipped. On 1,661 feature files from four public Karate repositories this took the criticals from 1,241 to 5 (the rest became warnings or were skipped).
- `karate-hardcoded-uuid`: reports a fixed ID only when it ends up in a request body (inline or through a constant the same scenario sends). Constants for reference data, `match` values, `param`/`header`, `path`/`url` and function arguments are left alone. On folio-integration-tests: 1,034 → 104 findings.
- `karate-status-only-success`: skips setup/cleanup scenarios (imperative names such as "Create item", "clean test instance") and setup/helper files; "creates a user"-style behaviour names are still checked.
- `karate-duplicate-scenario`: copies spread over several files (usually pasted setup) are `info`; copies in the same file stay `warning`.
- `karate-endpoint-coverage-overlap` is now off by default (several scenarios per endpoint is normal practice; it produced 8,348 findings on one real suite and cost 3 score points each). Enable it with `"karate-endpoint-coverage-overlap": {}` in `.testpulse/config.json`. Rules can now carry `defaultOff` in the registry.

### Security hygiene
- `hardcoded-secret` (critical) skips obvious stand-ins: values that say they are fake or test (`xoxb-fake-token-for-testing`), trivial sequences (`1234567890`), placeholder words (`not-used`, `old-password`, `hash-password`) and one-line PEM stubs (`"-----BEGIN PRIVATE KEY-----\nTEST_KEY\n-----END..."`). On n8n, immich and cal.com: 51 findings to 1.

### Robustness
- Large or crafted files can no longer stall an analysis: Cucumber Java step files and Karate files with thousands of identical scenarios took quadratic time (also in 0.3.0). The new Java parser is linear with bounded patterns; files close to the 2 MB limit analyse in seconds. Karate duplicate and overlap findings list at most 200 sibling scenarios.

## 0.3.0 — 2026-11-21
- Rule descriptions rewritten to match how the narrowed rules actually behave (`no-assertion`, `happy-path-only`, `name-body-mismatch`, …); no change to findings or scores.
- The Action's default `testpulse-version` is now `~0.3.0`.
- Hard-wait rules (Playwright `no-hard-wait`, Karate `karate-explicit-sleep` / `karate-retry-plus-sleep`, Cucumber `cucumber-java-explicit-sleep`) now recognise sleeps behind any common helper namespace (`helpers`, `utils`, `tools`, `fixtures`, `helperFunctions`, `support`, `common`, `lib`) and `sleep` / `pause` / `delay`, not only `helpers.sleep`. Karate `def x = utils.foo` aliases resolve the same way.
- GitHub Action rewritten for the Marketplace: installs the published CLI from npm (no source build), inputs via environment, summary comment that updates in place, optional SARIF upload, `min-score`, `changed-since`; logic unit-tested (`action/`).
- Windows: cross-platform build and test scripts, CI job on `windows-latest`, LF line endings enforced for fixtures.
- Dashboard API: the repo-scan route resolves the CLI engine correctly (it could not run before).

## 0.2.1 — 2026-11-20
- npm manifest: `homepage` points to https://testpulse.app; leftover example comment removed from the build.

## 0.2.0 — 2026-11-20
First npm release (package renamed to `testpulse`).
- 46 rules across Playwright, Karate and Cucumber, now with a category and a one-line suggestion per finding.
- Security hygiene rules for test code (secrets, TLS, production URLs, PII, secrets in output).
- `security-coverage`: endpoint × test-kind matrix against an OpenAPI spec (401 / 403 / BOLA / input validation) for Karate and Playwright API tests.
- `ai-coverage` (OWASP LLM test coverage) and `audit-mcp` (MCP tool descriptions).
- `judge`: optional LLM review of test quality with your own Anthropic key (secrets redacted, cached).
- `--format sarif|json`, `--changed-since <ref>`, `--version`.
- Rules were narrowed after measuring them on 602 files from public repositories; see docs/VALIDATION.md.
- Dashboard: every API route now requires an admin session or a project-scoped token; login sessions with MFA, brute-force lockout and SSRF protections (docs/SECURITY.md).

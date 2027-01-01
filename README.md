# Testpulse

[![CI](https://github.com/testpulse-dev/testpulse/actions/workflows/ci.yml/badge.svg)](https://github.com/testpulse-dev/testpulse/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/testpulse?color=a78bfa)](https://www.npmjs.com/package/testpulse)
[![license](https://img.shields.io/badge/license-MIT-a78bfa)](LICENSE)
[![node](https://img.shields.io/node/v/testpulse?color=a78bfa)](package.json)

**Your tests are green. Do they check anything?**

Testpulse is static analysis for Playwright, Cypress, Vitest/Jest API, Karate and Cucumber suites. It finds tests that pass but verify nothing, and shows which
security behaviours your tests never exercise (no 401 test, no 403 test, no test of another user's data). It runs on your machine,
needs no changes to your CI, and nothing leaves it unless you ask. REST Assured (Java) feeds `security-coverage`, and Selenium (Java: JUnit, TestNG, Page Objects) support is early.

Site: **[testpulse.app](https://testpulse.app)** · Interactive Playground: **[testpulse.app/playground](https://testpulse.app/playground/)** · Live PR demo: **[testpulse-dev/testpulse-demo#1](https://github.com/testpulse-dev/testpulse-demo/pull/1)**

## Try it

```bash
npx testpulse ./e2e
```

```text
  test/corpus/ai-generated/users/tests/users.spec.ts
    ⚠ [status-only-success (ai-slop)] line 9: Test "returns 200 for valid credentials" asserts only a 2xx status —
      the returned/changed data is never verified
      → Also assert the response body or follow up with a read (e.g. GET after create/update/delete)
    ⚠ [status-only-success (ai-slop)] line 30: Test "creates a user" asserts only a 2xx status —
      the returned/changed data is never verified
    … (3 more)

Quality score: 58/100 (grade D)
  Tests analysed:        12
  Clean files:           0% (0/1)
  Findings per 100 tests: 42 (0 critical, 5 warning, 0 info)
```

`node_modules` and build output are skipped, and a file that cannot be parsed is listed as not checked rather than counted as clean.

That is real output on one of the AI-written fixtures in this repo (long lines wrapped, three findings omitted; the score is a density, weighted findings per test, so it does not collapse to 0 on a big suite). The exit code is 1 when a critical issue is found (`--no-exit` to disable), so it works as a CI gate. Needs Node 20 or newer.

## What it finds

- **Tests that pass but verify nothing.** Missing, tautological and weak assertions, swallowed errors, commented-out assertions (`// expect(...)` and `// await expect(...)`), API tests that check a 2xx
  status and never look at the data, overly broad status checks (`< 500` or mixing 2xx/4xx), overmocked E2E routes, duplicated scenarios, flaky waits. Supports Playwright (with cross-file Page Object/helper resolution and 3-argument `test(title, { tag, annotation }, fn)`), Cypress, Vitest/Jest API tests (`supertest`, `fetch`, `axios`, `ky`), Karate, Cucumber (JS/TS and Java), and early Selenium (Java).
- **Security gaps against your OpenAPI spec.** Which endpoints have no test for 401, 403, another user's resource (BOLA/IDOR) or invalid input — with SARIF output (`--format sarif`), git-diff mode (`--openapi-base origin/main`), and deterministic test scaffolding (`--scaffold playwright|karate`):

  ```bash
  npx testpulse security-coverage ./tests --openapi openapi.yaml --min-coverage 60
  npx testpulse security-coverage ./tests --openapi openapi.yaml --scaffold playwright
  ```

  ```text
  ENDPOINT              AUTH  401  403  BOLA  INPUT
  GET /bookings          🔒   ✓   ·    ·     ·
  POST /bookings         🔒   ✓   ✗    ·     ✓
  GET /bookings/:id      🔒   ✓   ✗   ✗     ·
  DELETE /bookings/:id   🔒   ✓   ✗   ✗     ·

  Security coverage: 50% (5/10 applicable checks)
  ```

  Works for Karate, Playwright API, Cypress (`cy.request`), Vitest/Jest API (`supertest`, `fetch`, `axios`, `ky`), and REST Assured (Java) tests.

  ![Testpulse OpenAPI security coverage matrix and generated Playwright scaffold](docs/assets/security-coverage-scaffold.svg)
- **Built-in MCP server (`npx testpulse mcp`).** Let Claude Code, Cursor, VS Code, or Antigravity run `testpulse_analyze`, `testpulse_security_coverage`, and `testpulse_list_rules` locally over stdio with workspace path guardrails and secret redaction. See [docs/MCP.md](docs/MCP.md).
- **Zero-friction onboarding for legacy suites.** Auto-detect tests and OpenAPI specs with `npx testpulse init`, suppress individual lines with `// testpulse-disable-next-line <rule> -- <reason>` (or `# ...` in Karate), and ratchet down legacy findings with `npx testpulse baseline` / `--prune`.
- **Security hygiene in test code.** Hardcoded secrets (AWS, GitHub, Stripe, Slack, Google, Anthropic, OpenAI, GitLab, npm, HuggingFace, JWTs, PEM keys, Basic/Bearer tokens), disabled TLS verification, production URLs, real-looking PII, secrets printed to test output.
- **Tests of AI apps and MCP servers.** OWASP LLM test coverage (`ai-coverage`) and an audit of an MCP server's tool descriptions (`audit-mcp`).

The full list is in [docs/RULES.md](docs/RULES.md) (56 rules, generated from the code).

## In CI

```yaml
permissions:
  contents: read
  pull-requests: write # needed for PR summary comments (or set comment-on-pr: false)

steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
      persist-credentials: false
  - uses: testpulse-dev/testpulse@v0.6.2
    with:
      path: ./e2e
      min-score: 60
      openapi: ./openapi.yaml
      fail-on-security-gap: critical
```

Add `upload-sarif: true` to get findings (and OpenAPI security gaps when `openapi` is set) as GitHub code-scanning alerts (needs `security-events: write`), and `changed-since: origin/main` to report
only files and OpenAPI operations changed in the branch. On the command line these are `--format sarif --output testpulse.sarif`, `--format html --output report.html`, `--format markdown`, and `--changed-since origin/main`. See [docs/GITHUB-ACTION.md](docs/GITHUB-ACTION.md), [docs/CI.md](docs/CI.md) (GitLab CI & Azure DevOps), and [docs/CLI.md](docs/CLI.md).

See a live PR comment and SARIF code-scanning annotations on [testpulse-dev/testpulse-demo#1](https://github.com/testpulse-dev/testpulse-demo/pull/1).

![Testpulse GitHub Action PR comment preview showing quality score and OpenAPI security coverage table](docs/assets/action-pr-comment.svg)

## Evidence, and its limits

| What | Result |
| --- | --- |
| Rules run on 602 test files from Rocket.Chat, Grafana, Superset, Supabase and Karate | the first version of several rules produced mostly false positives; each was narrowed, before/after recorded |
| 120 AI-written API tests, labelled by an independent reviewer | only 7 were slop, almost all "asserts status 200, never checks the data" |
| Security coverage of five AI-written suites against their specs | 25–83%: happy paths and many 401s covered, most "another user's resource" and invalid-input cases missing |

These are small samples. Rules were tuned on the same files they were measured on, the labels come from an AI reviewer rather than a person, and the
specs for the security exercise were written for it. Treat the numbers as a regression check, not a benchmark. The full history, including a first run
that was wrong, is in [docs/VALIDATION.md](docs/VALIDATION.md).

Rules are heuristics: expect false positives. You can suppress a finding by fingerprint, turn a rule off or re-grade it
([docs/CONFIG.md](docs/CONFIG.md)), and false-positive reports are the most useful contribution you can make
([CONTRIBUTING.md](CONTRIBUTING.md)).

## Privacy

- Analysis runs **locally**. Nothing is uploaded unless you pass `--push` with the address of a server you run yourself. Uploads require `https://` outside loopback (`localhost` / `127.0.0.1` / `::1`) even without an authentication token, and reject HTTP redirects.
- `testpulse judge` is opt-in, supports **Anthropic** (`ANTHROPIC_API_KEY`, default model `claude-haiku-4-5-20251001`) and any **OpenAI-compatible** endpoint (`TESTPULSE_JUDGE_PROVIDER=openai` with OpenAI, Gemini OpenAI-compat, or local Ollama via `TESTPULSE_JUDGE_BASE_URL`), and sends test code only when you run that command — with credentials redacted and untrusted code wrapped in per-call random boundary markers.
- `audit-mcp --stdio` starts the command you give it on your machine, so only audit servers you would run anyway.

## More

| | |
| --- | --- |
| [docs/CLI.md](docs/CLI.md) | all flags, exit codes and subcommands |
| [docs/MCP.md](docs/MCP.md) | built-in MCP server for Claude Code, Cursor, VS Code & Antigravity |
| [docs/RULES.md](docs/RULES.md) | every rule (56 rules) |
| [docs/GITHUB-ACTION.md](docs/GITHUB-ACTION.md) | GitHub Action inputs, security coverage, SARIF, PR comments, GHES |
| [docs/CI.md](docs/CI.md) | GitLab CI and Azure DevOps Pipelines templates |
| [examples/demo-repo/](examples/demo-repo/) | live PR demo suite ([testpulse-dev/testpulse-demo#1](https://github.com/testpulse-dev/testpulse-demo/pull/1)) |
| [docs/CONFIG.md](docs/CONFIG.md) | inline ignores, baseline ratchet mode, rule config, v2 density scoring |
| [docs/VALIDATION.md](docs/VALIDATION.md) | how the rules were measured |
| [docs/DASHBOARD.md](docs/DASHBOARD.md) | the self-hosted dashboard (history, flaky detection, Slack digests); early |
| [docs/SECURITY.md](docs/SECURITY.md) · [SECURITY.md](SECURITY.md) | security model, reporting a vulnerability |
| [CHANGELOG.md](CHANGELOG.md) | release history |

## Project

```
packages/cli/             the analyzer (this is what `npx testpulse` runs)
action.yml · action/       the GitHub Action (installs the published CLI from npm)
apps/api/ · apps/web/     self-hosted dashboard (Fastify + Postgres, React)
site/                     the landing page (static)
docs/                     documentation
```

Run `pnpm run check` from the repository root to typecheck and test all workspaces (`packages/cli`, `apps/api`, `apps/web`), verify the npm tarball, and regenerate `docs/RULES.md`.

Early release (v0.6) · MIT licensed, see [LICENSE](LICENSE) · Built in public — read methodology and limits in [docs/VALIDATION.md](docs/VALIDATION.md).

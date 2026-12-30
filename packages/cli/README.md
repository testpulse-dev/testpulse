# testpulse

Static analysis for test suites. It finds tests that pass but verify nothing, and shows which security behaviours your tests never exercise.
Works on Playwright, Cypress, Vitest/Jest API (`supertest`, `fetch`, `axios`, `ky`), Karate, Cucumber (JS/TS and Java), and REST Assured (Java, for `security-coverage`). Selenium (Java: JUnit, TestNG, Page Objects) support is early.

```bash
npx testpulse ./e2e
```

Exit codes: `0` clean (or `--no-exit`), `1` critical findings or gate threshold failed, `2` usage, runtime or upload error.

The report shows a 0–100 score (v2 density: weighted findings per test, so large suites do not collapse to 0), a grade A–F, the share of files
with no findings, and findings per 100 tests. The weights (10 / 3 / 1) are a judgement; details are in the repository's `docs/CONFIG.md`.

## What it checks (56 rules)

- **Test quality**: missing or tautological assertions, swallowed errors, status-only API tests, commented-out assertions, duplicated scenarios, flaky waits and more (`testpulse --help` lists every command; full list in `docs/RULES.md`).
- **Security hygiene in tests**: hardcoded secrets (AWS, GitHub, Stripe, Slack, Google, Anthropic, OpenAI, GitLab, npm, HuggingFace, JWTs, PEM keys, Basic/Bearer auth), disabled TLS verification, production targets, real-looking PII, secrets in test output.
- **Security coverage** against an OpenAPI spec: which endpoints have no test for 401, 403, another user's resource (BOLA/IDOR) or invalid input.
- **AI apps and MCP servers**: OWASP LLM test coverage and an audit of an MCP server's tool descriptions.

## Commands

```bash
npx testpulse <path> [--min-score 60] [--fail-on critical|warning]  # analyse a directory or file
npx testpulse rules [--framework playwright] [--category <cat>] [--format json] # list registered static rules
npx testpulse init [--baseline]                        # detect tests/OpenAPI, create config & CI YAML
npx testpulse baseline <path> [--prune]                # snapshot or prune legacy findings baseline
npx testpulse mcp                                      # start built-in read-only MCP server (stdio)
npx testpulse <path> --changed-since origin/main       # only files changed vs a git ref
npx testpulse <path> --format sarif --output out.sarif # SARIF for GitHub code scanning (also: json, html, markdown)
npx testpulse security-coverage <tests> --openapi openapi.yaml [--format sarif|html|markdown] [--openapi-base origin/main] [--scaffold playwright|karate]
npx testpulse ai-coverage <tests>
npx testpulse audit-mcp --stdio "npx -y some-mcp-server"
npx testpulse judge <path>                             # optional LLM review (Anthropic or OpenAI-compatible)
```

## GitHub Action

```yaml
permissions:
  contents: read
  pull-requests: write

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

Suppress findings inline (`// testpulse-disable-next-line <rule> -- <reason>` or `# ...` in Karate), snapshot legacy debt with `testpulse baseline`, suppress by fingerprint in `.testpulse/ignores.json`, and tune rules in `.testpulse/config.json`
(see the repository README).

## Privacy

Analysis runs locally and nothing is uploaded unless you pass `--push <url>` to your own Testpulse server. Uploads require `https://` outside loopback (`localhost` / `127.0.0.1` / `::1`) even without an authentication token, and reject HTTP redirects.
`judge` sends test code (credentials redacted, wrapped in per-call random prompt isolation boundaries) to Anthropic or any OpenAI-compatible endpoint (OpenAI, Gemini, local Ollama), and only when you run that command.
`mcp` runs locally over stdio with workspace path confinement and secret redaction.
`audit-mcp --stdio` starts the command you give it on your machine.

## Limits

These are heuristic rules, so expect some false positives. They were tuned on public repositories and a small set of AI-written tests, and
large real suites keep showing new ones (see [docs/VALIDATION.md](https://github.com/testpulse-dev/testpulse/blob/master/docs/VALIDATION.md)). The Selenium rules have only been tried on small public projects. Karate, Playwright API, Cypress (`cy.request`), Vitest/Jest API, and REST Assured (Java) tests are supported for the security matrix.

Early release (v0.6) · MIT licensed · Built in public — read methodology and limits in [docs/VALIDATION.md](https://github.com/testpulse-dev/testpulse/blob/master/docs/VALIDATION.md). Source and issues: https://github.com/testpulse-dev/testpulse

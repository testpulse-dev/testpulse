# CLI reference

All commands validate flags strictly using Node's built-in `util.parseArgs`: unknown flags fail fast with exit code `2` instead of being treated as file paths.

## Analyse flags

```bash
npx testpulse [path] [options]
```

`<path>` can be a directory (defaults to `./e2e` if present, otherwise `.`) or a single test file. Pass `-v` / `--version` to print the CLI version.

| Flag | Description |
|------|-------------|
| `--push <url>` | Push run to dashboard API |
| `--project <slug>` | Project slug (required with `--push`) |
| `--token <token>` | Bearer token (or `TESTPULSE_TOKEN` env var) |
| `--junit <glob>` | Parse JUnit XML for pass/fail per scenario |
| `--min-score <0-100>` | Exit 1 when the quality score is below this threshold |
| `--fail-on <critical\|warning>` | Minimum severity that causes exit 1 (default: `critical`) |
| `--no-exit` | Don't exit non-zero on findings, score gates, or parse errors |
| `--no-ignore` | Skip `.testpulse/ignores.json` |
| `--no-inline-ignore` | Skip inline `testpulse-disable-next-line` comments |
| `--baseline [file]` | Apply a baseline file (auto-applied when `.testpulse/baseline.json` exists) |
| `--no-baseline` | Ignore `.testpulse/baseline.json` and report all issues |
| `--print-fingerprints` | Show issue fingerprints inline |
| `--format <text\|sarif\|json\|html\|markdown>` | Output format; `sarif` feeds GitHub code scanning, `html` emits a standalone report, `markdown` emits pure GFM/CommonMark |
| `--output <file>` | Write report output (`sarif`, `json`, `html`, `markdown`) to a file |
| `--json-output <file>` | Additionally write JSON report to a file in the same run |
| `--sarif-output <file>` | Additionally write SARIF report to a file in the same run |
| `--changed-since <ref>` | Only report files changed vs a git ref (CI: `fetch-depth: 0`) |

`node_modules`, `dist`, `build`, `target` and Playwright report directories are not analysed. A file that cannot be parsed is listed under
"Could not be analysed" and does not count as clean; if 100% of scanned files fail to parse (and `--no-exit` is not set), the CLI exits with code `2`.

### Listing registered rules

```bash
npx testpulse rules [--framework playwright|cypress|vitest|jest|karate|cucumber|selenium] [--category <cat>] [--format text|json]
```

### Supported frameworks

- **Playwright** (`@playwright/test` imports, custom-fixture specs, and Playwright cues such as `page.*`, `locator()`, or `{ page, request, context, browser }` across `*.{spec,test,e2e,pw,api,int}.{ts,tsx,js,jsx}` files; plain Jest/Vitest `.spec.ts` unit tests without HTTP calls or Playwright cues are skipped unless `scanUnitTests: true`) with cross-file TypeScript/JavaScript Page Object & helper resolution
- **Cypress** (`*.cy.{ts,tsx,js,jsx}`, `'cypress'` imports, or `cy.*` inside `it`/`describe`)
- **Vitest / Jest API tests** (`supertest`, `fetch`, `axios`, `ky`); plain unit tests without an HTTP layer are skipped unless `scanUnitTests: true` is set in `.testpulse/config.json` (see [docs/CONFIG.md](CONFIG.md))
- **Karate** (`.feature`), **Cucumber** (TS & Java steps), **Selenium** (Java), and **REST Assured** (Java, extracted for `security-coverage`)

For GitLab CI and Azure DevOps Pipelines templates (HTML report artifacts, exit gates, and Markdown MR/PR comments), see [docs/CI.md](CI.md).

### Exit codes

- `0` — no blocking findings (or `--no-exit` passed)
- `1` — findings at/above `--fail-on` (default `critical`; new findings only when a baseline is active), `--min-score` not met, or a subcommand gate (`security-coverage --min-coverage`, `judge --min-score`, `--fail-on`) did not pass
- `2` — invalid arguments, 100% parse failure (without `--no-exit`), corrupt config/baseline, runtime failure, or failed HTTP upload (`--push`, `ingest-openapi`, `ingest-docs`, `scan-codebase`)

Uploads (`--push`, `ingest-openapi`, `ingest-docs`, `scan-codebase`, and `judge` via `TESTPULSE_JUDGE_BASE_URL`) require `https://` outside loopback (`localhost`, `127.0.0.1`, `::1`), even without an authentication token; set `TESTPULSE_ALLOW_INSECURE_HTTP=1` only on a trusted private network.

---

## Onboarding & legacy repos

### `init`

```bash
npx testpulse init [path] [--baseline] [--force]
```

Auto-detects test directories (Playwright, Cypress, Vitest/Jest, Karate, Cucumber, Selenium, REST Assured) and OpenAPI specs (`openapi.{yaml,yml,json}`, `swagger.*`), creates `.testpulse/config.json` (preserving an existing one unless `--force`), optionally snapshots an initial `.testpulse/baseline.json` with `--baseline`, and prints a ready-to-paste `.github/workflows/testpulse.yml` block.

### `baseline` (ratchet mode)

```bash
# record current findings as non-blocking legacy debt
npx testpulse baseline ./e2e [--output .testpulse/baseline.json]

# normal runs auto-apply .testpulse/baseline.json and only fail CI on NEW criticals
npx testpulse ./e2e

# remove fixed findings from the baseline without adding new ones
npx testpulse baseline ./e2e --prune
```

See [docs/CONFIG.md](CONFIG.md) for inline suppressions, `requireIgnoreReason`, and baseline details.

---

## Built-in MCP server

```bash
npx testpulse mcp [--root <workspace-dir>]
```

Starts a read-only stdio MCP server exposing `testpulse_analyze`, `testpulse_security_coverage`, and `testpulse_list_rules`. See [docs/MCP.md](MCP.md) for client setup snippets (Claude Code, Cursor, VS Code, Antigravity) and workspace security guardrails.

---

## Security coverage, AI apps, MCP audit and the LLM judge

### Security coverage (OpenAPI × tests)

```bash
npx testpulse security-coverage ./tests --openapi openapi.yaml \
  [--format text|json|sarif|html|markdown] [--output <file>] \
  [--json-output <file>] [--sarif-output <file>] \
  [--openapi-base <ref> | --changed-since <ref>] \
  [--scaffold [playwright|karate]] \
  [--fail-on critical|warning] [--min-coverage 70]
```

Reads `security`, `responses` and input constraints from the spec, classifies every Playwright, Karate, Cypress, Vitest/Jest API, or REST Assured (Java) test call
(happy / 401 / 403 / cross-user / invalid-input) and prints an endpoint × test-kind matrix with gaps sorted by risk:
`missing-unauthenticated-test`, `missing-forbidden-test`, `missing-object-level-authz-test` (BOLA/IDOR),
`missing-input-validation-test`, `undocumented-endpoint-tested`.

- **`--format sarif --output security.sarif`**: emits SARIF 2.1.0 with each gap anchored to the operation's line in the OpenAPI file (for GitHub Code Scanning).
- **`--format html --output security-coverage.html`**: emits a self-contained single-file HTML report (zero external CDNs, inline CSS, color-coded endpoint matrix, and filterable gaps).
- **`--format markdown`**: emits pure CommonMark/GFM Markdown suitable for GitLab MR notes, Azure DevOps PR comments, and Jira comments (see [docs/CI.md](CI.md)).
- **`--openapi-base <ref>`** (or `--changed-since <ref>`): diffs the OpenAPI spec against a base git ref and checks only endpoints added or security-modified on the current branch.
- **`--scaffold [playwright|karate]`**: deterministically generates runnable skeleton tests (no LLM) for missing 401, 403, BOLA/IDOR, and 400/422 validation checks (writes to stdout or `--output <file>`).

### LLM judge (optional, bring your own key)

```bash
# Anthropic (default)
export ANTHROPIC_API_KEY=...
npx testpulse judge ./e2e --changed-since origin/main [--max-files 10] [--min-score 3] [--no-cache] [--format json]

# OpenAI-compatible (OpenAI, Gemini OpenAI-compat, local Ollama)
export TESTPULSE_JUDGE_PROVIDER=openai
export OPENAI_API_KEY=...                         # or TESTPULSE_JUDGE_API_KEY
export TESTPULSE_JUDGE_MODEL=gpt-4o-mini          # optional
export TESTPULSE_JUDGE_BASE_URL=http://localhost:11434/v1  # optional (Ollama works without API key)
npx testpulse judge ./e2e

npx testpulse judge-eval labels.json ./e2e        # agreement with your own human scores
```

Reviews each test against the behaviour its name promises (score 1–5, missing cases, a suggested test for weak ones),
using the static findings and locally imported modules as context. Test code is sent **only when you run `judge`**,
with credentials redacted first and untrusted code wrapped in per-call random boundary markers for prompt isolation; LLM responses are strictly validated against the evaluation schema. Local imports are followed only within the git repository. Results are cached by content hash in your user cache directory (`~/.cache/testpulse/judge`, or `TESTPULSE_CACHE_DIR`); pass `--no-cache` to bypass the cache. On `judge`, `--min-score <1-5>` scores the 1–5 judge average (on `analyse`, `--min-score <0-100>` checks the 0–100 static quality score).

### Testing AI apps and auditing MCP servers

```bash
npx testpulse ai-coverage ./tests [--fail-on critical]
npx testpulse audit-mcp --stdio "npx -y some-mcp-server" [--env KEY=VAL] --tests ./tests [--fail-on critical]
npx testpulse audit-mcp --url https://mcp.example.com/mcp
```

- `ai-coverage` detects LLM-backed apps from the tests themselves and checks for OWASP LLM-style tests: prompt injection (LLM01),
  system-prompt leakage (LLM07), unsafe output handling (LLM05) and, for agents/tools, permission and excessive-agency tests (LLM06).
  Presence is keyword-based, so treat a ✓ as "something targets this", not proof of quality.
- Two per-file rules run in the normal analysis: `nondeterministic-exact-match` and `eval-without-baseline`.
- `audit-mcp` lists a server's tools and flags tool poisoning (hidden instructions, exfiltration cues, invisible Unicode), excessive permissions,
  unconstrained free-form inputs, missing annotations and tools no test mentions. `--stdio` **starts the given command locally** — only audit servers you would run anyway.
  By default, `--stdio` passes only a minimal safe environment allowlist (`PATH`, `HOME`, `USER`, `TMPDIR`/`TEMP`/`TMP`, `LANG`, `LC_ALL`, `LC_CTYPE`, `NODE_ENV`, and Windows system basics); pass `--env KEY=VAL` (repeatable) to opt in specific environment variables for the child process.

---

## Dashboard ingestion subcommands

```bash
# upload an OpenAPI spec as coverage targets
npx testpulse ingest-openapi openapi.yaml --push <url> --project <slug>

# ingest business docs (.txt / .md / .docx) for LLM context
npx testpulse ingest-docs docs/ --push <url> --project <slug>

# scan app source code to auto-discover endpoints
npx testpulse scan-codebase src/ --push <url> --project <slug> --extract
```

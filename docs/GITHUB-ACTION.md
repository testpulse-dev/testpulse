# GitHub Action

Runs Testpulse on pull requests and pushes in a single CLI pass: quality score, critical issues, optional OpenAPI security-coverage matrix, a summary comment that updates in place, optional inline annotations through GitHub code scanning (SARIF), and a failing check when quality or security bars are not met. It installs the published CLI from npm (Node 20+ on the runner), so it starts in seconds and nothing is built from source.

```yaml
name: Test quality
on: [pull_request]

permissions:
  contents: read
  pull-requests: write      # for the summary comment
  security-events: write    # only if upload-sarif is true

jobs:
  testpulse:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0     # needed for changed-since
          persist-credentials: false
      - uses: testpulse-dev/testpulse@v0.6.1
        with:
          path: ./e2e
          changed-since: origin/main
          min-score: 60
          openapi: ./openapi.yaml
          min-security-coverage: 60
          fail-on-security-gap: critical
          upload-sarif: true
```

Pin the action to a full commit SHA if your policy requires it (`uses: testpulse-dev/testpulse@<sha> # v0.6.1`).

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `path` | `.` | Directory with the tests, relative to the workspace |
| `fail-on-critical` | `true` | Fail the step when critical issues are found |
| `min-score` | `0` | Fail when the quality score is below this value (0 disables) |
| `comment-on-pr` | `true` | Post and keep updating a summary comment on pull requests (needs `pull-requests: write`; on forks the token is read-only and the step only warns) |
| `changed-since` | | Report only files changed versus this git ref (e.g. `origin/main`). Also scopes `openapi` security-coverage to added/modified operations |
| `upload-sarif` | `false` | Upload findings (and security-coverage gaps when `openapi` is set) to code scanning as inline annotations (needs `security-events: write`) |
| `openapi` | | Path to an OpenAPI 3.x spec (`.yaml`/`.yml`/`.json`) to run `security-coverage` and embed the `ENDPOINT \| AUTH \| 401 \| 403 \| BOLA \| INPUT` matrix in the PR comment and step summary |
| `min-security-coverage` | `0` | Fail when security coverage % is below this integer threshold (0 disables; used with `openapi`) |
| `fail-on-security-gap` | `none` | Fail on security-coverage gaps at or above this level: `critical`, `warning`, or `none` (used with `openapi`) |
| `junit` | | JUnit XML glob for per-scenario pass/fail |
| `api-url`, `project`, `token` | | Push the run to your own self-hosted Testpulse server (https only; set all three) |
| `testpulse-version` | `~0.6.1` | npm version range or dist-tag of the CLI to run (pin an exact version such as `0.6.1` for strict reproducibility) |

## Outputs

- `score` — Quality score (0–100)
- `critical` — Number of critical issues (new criticals when `.testpulse/baseline.json` is active)
- `security-coverage` — Security coverage percentage (0–100), set when `openapi` is provided
- `security-gaps` — Number of security coverage gaps, set when `openapi` is provided

## Notes

- Test analysis runs in a **single** CLI invocation (`--json-output` + optional `--sarif-output`), avoiding repeated parsing. When `openapi` and `upload-sarif` are both enabled, the security-coverage SARIF run is merged into the uploaded SARIF document.
- Inputs reach the script as environment variables, never through string interpolation into a shell, so a branch name or path cannot inject commands.
- The analysed repository's `.testpulse/config.json`, `ignores.json`, and `baseline.json` apply, so a pull request can adjust rules or suppress findings. If the gate must resist that, require review for changes under `.testpulse/` (for example with `CODEOWNERS`).
- Nothing leaves the runner except the optional `api-url` push and the GitHub API calls (comment, code scanning).
- The logic lives in `action/run.mjs` and is covered by `action/run.test.mjs`; `.github/workflows/dogfood.yml` runs the Action against `examples/` on every push.

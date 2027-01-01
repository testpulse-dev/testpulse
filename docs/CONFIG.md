# Configuration, suppression, baseline and scoring

## Suppressing false positives

### 1. Inline suppressions

Suppress a specific finding directly on the line before it:

```ts
// Playwright / TypeScript / JavaScript / Java:
// testpulse-disable-next-line no-hard-wait -- animation takes 150ms to settle
await page.waitForTimeout(150)

// Multiple rules on the same line:
// testpulse-disable-next-line no-hard-wait, no-css-selector -- legacy widget
```

```gherkin
# Karate / Gherkin (.feature):
# testpulse-disable-next-line karate-print-in-test -- staging rollout trace
* print response
```

- Inline suppressions are counted and reported in both text (`Suppressed inline: N`) and JSON output.
- Pass `--no-inline-ignore` to disable inline comments for a run.
- Set `"requireIgnoreReason": true` in `.testpulse/config.json` to require `-- <reason>` on every inline directive (directives without a reason are ignored and reported).

### 2. `.testpulse/ignores.json` (fingerprint ignores)

```bash
# print fingerprints
testpulse ./e2e --print-fingerprints
```

```json
// .testpulse/ignores.json
{
  "version": 1,
  "ignores": [
    {
      "fingerprint": "ba3c199b89df",
      "rule": "karate-generic-scenario-name",
      "reason": "intentional demo scenario"
    }
  ]
}
```

Ignores can also be managed from the dashboard UI. Stale ignores (fingerprint no longer matches any issue) are surfaced in the report and dashboard.

---

## Baseline / ratchet mode (legacy suites)

Adopt Testpulse on an existing suite without fixing every legacy finding first:

```bash
# Snapshot current issue fingerprints into .testpulse/baseline.json
npx testpulse baseline ./e2e

# Normal runs auto-apply .testpulse/baseline.json:
# - existing baseline findings do NOT block CI
# - NEW critical findings still fail with exit 1
npx testpulse ./e2e

# Shrink the baseline once teams fix old findings (never adds new ones)
npx testpulse baseline ./e2e --prune
```

- Pass `--baseline <file>` to use a custom baseline file, or `--no-baseline` to ignore `.testpulse/baseline.json` and view all findings.
- When baseline findings are fixed, the report tells you how many entries can be pruned via `testpulse baseline --prune`.

---

## `.testpulse/config.json`

Create a starter config automatically with `npx testpulse init` (or `npx testpulse init --baseline`):

```json
{
  "rules": {
    "karate-endpoint-coverage-overlap": "off",
    "karate-print-in-test": { "severity": "warning" }
  },
  "ignoreFiles": ["**/legacy/**", "**/generated/**"],
  "productionDomains": ["api.mycompany.com"],
  "requireIgnoreReason": false,
  "scanUnitTests": false
}
```

- `scanUnitTests` defaults to `false`: plain Vitest/Jest unit tests that do not make HTTP calls (`supertest`, `fetch`, `axios`, `ky`) are skipped unless `scanUnitTests: true` is configured.
- Unknown top-level keys (such as typos like `"ignoreFile"`) and unknown rule IDs emit a warning during analysis instead of failing silently; `"$schema"` is allowed as a recognized top-level key for editor autocomplete.
- Some rules are **off by default** because they measured as noise on real suites (marked in [RULES.md](RULES.md)); enable one with `"karate-endpoint-coverage-overlap": {}` or `{ "off": false }`.

---

## Scoring

Since 0.4.0 the score measures density, not an absolute count (formula version 2, reported as `scoreVersion` in JSON):

```
weight  = 10 × critical + 3 × warning + min(info, 0.3 × max(tests, 10))
score   = round(100 × max(0, 1 − weight / max(tests, 10) / 3))
```

An average of three weighted points per test is a score of 0. Suites with fewer than 10 tests are scored as if they had 10, so a
handful of tests does not decide the number. Stylistic `info` findings are capped at `0.3` weighted density (a maximum 10-point
penalty), so an `info` flood never drops the score to `0` alongside grade `A`. If 100% of scanned files fail to parse
(`parseError`) — or yield zero clean files, tests, and findings — the score is forced to `0` (grade `F`). The report also shows:

- **grade**, from critical + warning findings per 100 tests: A up to 5, B up to 15, C up to 40, D up to 100, F above. A critical finding
  caps the grade at B.
- **clean files**: the share of analysed files with no finding at all.
- **tests analysed** and **findings per 100 tests**.

A critical issue still makes the CLI exit 1 (unless `--no-exit` or present in `.testpulse/baseline.json`), whatever the score. The weights and the divisor are a judgement, not
a calibration against outcomes such as escaped defects. Cucumber step-definition files add findings but no tests, because the tests
are the scenarios in the feature files.

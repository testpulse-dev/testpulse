# Creating and Publishing the `testpulse-demo` Showcase Repository

This guide explains how to turn [`examples/demo-repo/`](../examples/demo-repo/) into a standalone public GitHub repository (`testpulse-demo`) with a permanent open Pull Request that demonstrates Testpulse in action:

- Automated PR summary comment (`<!-- testpulse-report -->`) with quality score and the `ENDPOINT | AUTH | 401 | 403 | BOLA | INPUT` security coverage matrix.
- Inline SARIF annotations on the PR diff and findings in **Security -> Code scanning**.
- Failing CI check on critical security coverage gaps (`fail-on-security-gap: critical`) while quality score stays above `min-score: 60`.

## Blueprint Contents

[`examples/demo-repo/`](../examples/demo-repo/) contains:

| File | Purpose |
| --- | --- |
| `README.md` | Overview and local CLI commands for visitors |
| `package.json` | Minimal Playwright + Testpulse manifest |
| `.github/workflows/testpulse.yml` | PR workflow running `testpulse-dev/testpulse@v0.5.1` with `openapi`, `upload-sarif: true`, `comment-on-pr: true`, `changed-since: origin/main` |
| `openapi.yaml` | OpenAPI 3.0.3 Booking & Invoicing API with `bearerAuth`, public endpoints (`/health`, `/auth/login`), and authenticated endpoints (`/users/me`, `/bookings`, `/bookings/{bookingId}`, `/invoices/{invoiceId}`, `/invoices/{invoiceId}/pay`) |
| `tests/bookings.spec.ts` | Playwright API tests with intentional `status-only-success` warnings and missing `401`, `403`, `BOLA/IDOR`, and `400` checks |
| `tests/invoices.spec.ts` | Playwright API tests with intentional `status-only-success` warning and missing `401`, `403`, `BOLA/IDOR`, and `422` checks |

## Important: Why `openapi.yaml` Must NOT Be on `main` Initially

The workflow in `.github/workflows/testpulse.yml` sets:

```yaml
changed-since: origin/main
```

In `action/run.mjs`, `changed-since: origin/main` passes `--openapi-base origin/main` to `testpulse security-coverage`. Testpulse compares the PR's `openapi.yaml` against `openapi.yaml` on `origin/main` and reports **only added or modified operations**.

- If `openapi.yaml` is already committed identically on `main`, the OpenAPI diff finds **0 changed operations**, so `security-coverage` reports 0 gaps and uploads 0 security-coverage SARIF alerts on the PR.
- By putting **only the bootstrap files** on `main` (`README.md`, `package.json`, `.github/workflows/testpulse.yml`) and introducing `openapi.yaml` + `tests/*.spec.ts` in the showcase PR branch, every endpoint in `openapi.yaml` is treated as newly added in the PR, producing the full security matrix, bot PR comment, and SARIF annotations.

## Step-by-Step Setup

### 1. Create the empty public GitHub repository

Create a new **public** GitHub repository named `testpulse-demo` (under your personal account or your organization once migrated), without initializing a README or license on GitHub.

Enable **Code scanning** (default or SARIF upload is supported automatically on public repositories once the workflow runs with `security-events: write`).

### 2. Push the bootstrap commit to `main` (without `openapi.yaml` or `tests/`)

Copy `examples/demo-repo/` into a fresh local directory outside this repo, initialize git on `main`, and commit **only** the bootstrap files:

```bash
mkdir testpulse-demo && cd testpulse-demo
git init -b main
cp -R /path/to/testpulse/examples/demo-repo/. .

git add README.md package.json .github/workflows/testpulse.yml
git commit -m "chore: bootstrap testpulse-demo workflow"
git remote add origin https://github.com/<owner>/testpulse-demo.git
git push -u origin main
```

Verify that `openapi.yaml` and `tests/` are **not** in `main` yet.

### 3. Push the showcase PR branch (`openapi.yaml` + `tests/`)

Create a feature branch from `main` and commit the API specification and Playwright tests:

```bash
git checkout -b feat/bookings-and-invoices-tests
git add openapi.yaml tests/
git commit -m "feat: add Booking & Invoicing OpenAPI spec and initial Playwright tests"
git push -u origin feat/bookings-and-invoices-tests
```

### 4. Open and pin the permanent showcase Pull Request

1. Open a Pull Request from `feat/bookings-and-invoices-tests` -> `main` (for example, titled: `feat: Booking & Invoicing API + Playwright tests (live Testpulse demo)`).
2. Wait for the `Testpulse` GitHub Action to complete and verify:
   - **PR conversation comment** (`<!-- testpulse-report -->`): shows `Quality score 80/100`, `0 critical issue(s), 3 issue(s) in total` (`status-only-success` warnings), and the OpenAPI security coverage table (`30%`, `6/20 applicable checks`, 4 critical + 10 warning gaps).
   - **PR Files changed / Security -> Code scanning**: shows SARIF annotations pointing directly at `tests/bookings.spec.ts`, `tests/invoices.spec.ts`, and `openapi.yaml` lines.
   - **Check status**: fails intentionally because `fail-on-security-gap: critical` catches the missing `401` and `BOLA/IDOR` tests on `DELETE /bookings/{bookingId}` and `POST /invoices/{invoiceId}/pay`.
3. **Do not merge or close this PR.** Leave it open permanently as the live interactive demo, and link to it from the repository README, landing page, or `docs/GITHUB-ACTION.md`.

## Keeping `testpulse-demo` Updated Across Releases

When publishing a new `testpulse-dev/testpulse` release tag (see [`docs/ORG-MIGRATION.md`](ORG-MIGRATION.md)):

1. Update `.github/workflows/testpulse.yml` in `testpulse-demo` (`main` branch) to pin the new `uses: testpulse-dev/testpulse@<tag>` release.
2. Verify the link in `testpulse-demo/README.md` points to `https://github.com/testpulse-dev/testpulse`.
3. Rebase or merge `main` into `feat/bookings-and-invoices-tests` so the open showcase PR re-runs with the updated workflow reference.

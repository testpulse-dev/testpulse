# GitHub Organization Migration Audit & Runbook (`testpulse-dev/testpulse`)

This document tracks the migration of Testpulse from the personal GitHub account `barurb1996/testpulse` to the GitHub organization **`testpulse-dev/testpulse`**.

## Migration Status Summary

- [x] **Step 1 — Create the `testpulse-dev` GitHub organization** *(Completed)*
- [x] **Step 2 — Transfer repository to `testpulse-dev/testpulse`** *(Completed — live on GitHub)*
- [ ] **Step 3 — Update npmjs.com Trusted Publisher (OIDC) to `testpulse-dev/testpulse`** *(Pending — manual on npmjs.com)*
- [ ] **Step 4 — Verify/update Cloudflare Pages & external `testpulse-demo` links** *(Pending — manual)*
- [x] **Step 5 — Update repository references & verify locally** *(Completed in repository; update local `git remote` and push manually)*
- [ ] **Step 6 — Cut new release tag, verify OIDC npm publish & GitHub Actions Marketplace listing** *(Pending — manual)*

---

## 1. Inventory of Migrated References

Verify no unintended legacy references remain with:

```bash
grep -rn --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git 'barurb1996' .
```

### Code, Workflows, Action Manifests, and Tests

| File | Line(s) | Migrated Target | Status |
| --- | --- | --- | --- |
| `action.yml` | `3` | `author: 'testpulse-dev'` | Updated |
| `.github/actions/testpulse-local/action.yml` | `3` | `author: testpulse-dev` | Updated |
| `.github/workflows/release.yml` | `5` | `# repository testpulse-dev/testpulse, workflow file release.yml.` | Updated |
| `.github/ISSUE_TEMPLATE/config.yml` | `4` | `url: https://github.com/testpulse-dev/testpulse/security/advisories/new` | Updated |
| `packages/cli/package.json` | `22` | `"url": "https://github.com/testpulse-dev/testpulse/issues"` | Updated |
| `packages/cli/package.json` | `26` | `"url": "git+https://github.com/testpulse-dev/testpulse.git"` | Updated |
| `packages/cli/src/commands/init.ts` | `113` | `'      - uses: testpulse-dev/testpulse@v0.5.0',` | Updated |
| `packages/cli/src/reporter/sarif.ts` | `61` | `informationUri: 'https://github.com/testpulse-dev/testpulse',` (`toSarif`) | Updated |
| `packages/cli/src/reporter/sarif.ts` | `141` | `informationUri: 'https://github.com/testpulse-dev/testpulse',` (`securityCoverageToSarif`) | Updated |
| `packages/cli/test/unit/v050-dx.test.ts` | `189` | `assert.match(res.out, /testpulse-dev\/testpulse@v0\.5\.0/)` | Updated |

### Documentation, Landing Page, and Demo Blueprint

| File | Line(s) | Migrated Target | Status |
| --- | --- | --- | --- |
| `README.md` | `3, 82` | CI badge URL + `uses: testpulse-dev/testpulse@v0.5.0` | Updated |
| `packages/cli/README.md` | `47, 68, 70` | `uses: testpulse-dev/testpulse@v0.5.0` + `docs/VALIDATION.md` links + GitHub repo URL | Updated |
| `docs/GITHUB-ACTION.md` | `20, 31` | `uses: testpulse-dev/testpulse@v0.5.0` + `uses: testpulse-dev/testpulse@<sha> # v0.5.0` | Updated |
| `site/index.html` | `33, 53, 140, 183, 220, 238, 250, 251, 258, 259` | Header/hero/footer GitHub links, `docs/MCP.md`, `docs/VALIDATION.md`, `docs/SECURITY.md` links, Action snippet, Discussions/Issues links | Updated |
| `docs/assets/action-pr-comment.svg` | `25` | `testpulse-dev/testpulse@v0.5.0` in SVG header | Updated |
| `examples/demo-repo/.github/workflows/testpulse.yml` | `19` | `uses: testpulse-dev/testpulse@v0.5.0` | Updated |
| `examples/demo-repo/README.md` | `3` | `https://github.com/testpulse-dev/testpulse` | Updated |
| `docs/DEMO-REPO.md` | `17, 82, 84, 85` | Setup instructions and `uses: testpulse-dev/testpulse@v0.5.0` | Updated |

---

## 2. Execution Runbook

### Step 1 — Create the GitHub organization `[Completed]`
1. [x] Created the `testpulse-dev` organization on GitHub.
2. [ ] Verify organization 2FA enforcement and Actions billing/limits in `testpulse-dev` settings.

### Step 2 — Transfer `barurb1996/testpulse` -> `testpulse-dev/testpulse` `[Completed]`
1. [x] Transferred repository to `testpulse-dev/testpulse` (live on GitHub).
2. [x] GitHub automatically activates web, API, `git` clone, and GitHub Action (`uses: barurb1996/testpulse@v0.5.0`) redirects to `testpulse-dev/testpulse`.
3. **CRITICAL: Do NOT create a new repository named `barurb1996/testpulse` after transferring.** Creating a repo with the old owner/name immediately destroys GitHub's redirects for existing users and workflows.

### Step 3 — Update npmjs.com Trusted Publisher (OIDC) `[Pending]`
`.github/workflows/release.yml` publishes `testpulse` to npm using **OIDC Trusted Publishing** (`id-token: write`, `environment: npm`) with no stored `NPM_TOKEN`. npm's OIDC verifier binds strictly to the exact GitHub `repository` claim (`testpulse-dev/testpulse`).

1. Sign in to **npmjs.com -> `testpulse` -> Settings -> Trusted publisher**.
2. Update the GitHub Actions trusted publisher repository to **`testpulse-dev/testpulse`** (workflow `release.yml`, environment `npm`).
3. Verify the `npm` environment still exists in `testpulse-dev/testpulse` -> **Settings -> Environments**.

> Until this step is completed, running `.github/workflows/release.yml` will fail at `npm publish --provenance --access public`.

### Step 4 — Update Cloudflare & external `testpulse-demo` references `[Pending]`
1. If Cloudflare Pages/Workers deploys `site/` (`testpulse.app`) or the hosted read-only demo (`demo.testpulse.app`) via GitHub integration, verify or reconnect the repository link to `testpulse-dev/testpulse`.
2. Update the standalone `testpulse-demo` repository (`.github/workflows/testpulse.yml` and `README.md`) to reference `testpulse-dev/testpulse` once the new release tag is published in Step 6.

### Step 5 — Update all repository references & run verification `[Completed — push pending]`
1. [x] Replaced all repository references from `barurb1996/testpulse` -> `testpulse-dev/testpulse` and `barurb1996` -> `testpulse-dev` across code, manifests, docs, landing page, SVG preview, and demo blueprint.
2. [x] Rebuilt `packages/cli` (`pnpm --filter testpulse run build`) and verified repository checks:
   ```bash
   pnpm --filter testpulse run build
   pnpm run check
   pnpm --filter @testpulse/web run build
   node --test action/
   ```
3. [ ] Update your local git remote and push the commit to `testpulse-dev/testpulse`:
   ```bash
   git remote set-url origin git@github.com:testpulse-dev/testpulse.git
   git push origin master
   ```

### Step 6 — Tag a new release, verify OIDC & publish to GitHub Actions Marketplace `[Pending]`
1. Bump `packages/cli/package.json` version (e.g. `0.5.1`), update Action version pins (`testpulse-dev/testpulse@v0.5.1`) if desired, commit, and push git tag `v0.5.1`.
2. Keep the existing `v0.5.0` tag intact so existing users pinned to `barurb1996/testpulse@v0.5.0` continue working via GitHub's redirect.
3. Run `.github/workflows/release.yml` (`workflow_dispatch`) to confirm OIDC Trusted Publishing succeeds from `testpulse-dev/testpulse`.
4. Draft a GitHub Release on `testpulse-dev/testpulse` for the new tag and check **"Publish this Action to the GitHub Marketplace"** (uses root `action.yml`).
5. Verify `testpulse-dev/testpulse@v0.5.1` resolves cleanly in CI (e.g., on `testpulse-demo` and `.github/workflows/dogfood.yml`).

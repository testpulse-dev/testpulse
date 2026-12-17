# CI/CD Templates (GitLab CI, Azure DevOps, and Markdown Comments)

Use Testpulse in any CI system with Node.js 20+:

- `--format html --output <file>` generates a self-contained HTML report (zero external CDNs, inline CSS, filterable findings and OpenAPI security matrix) ideal for CI build artifacts.
- `--format markdown` outputs pure CommonMark/GFM Markdown (no raw HTML tags) suitable for GitLab Merge Request notes, Azure DevOps Pull Request comments, and Jira comments.
- Exit code `1` fails the pipeline automatically when blocking critical issues or security-coverage thresholds fail (unless `--no-exit` is passed).

For GitHub Actions, see [docs/GITHUB-ACTION.md](GITHUB-ACTION.md).

---

## GitLab CI (`.gitlab-ci.yml`)

### Quality Gate + HTML Artifact

This job runs Testpulse on `./e2e`, fails the pipeline on critical findings (exit code `1`), and always uploads `testpulse-report.html` as a downloadable job artifact (`when: always`) so failures can still be inspected.

```yaml
stages:
  - test

testpulse-quality:
  stage: test
  image: node:20
  script:
    - npx testpulse ./e2e --format html --output testpulse-report.html
  artifacts:
    when: always
    expire_in: 14 days
    paths:
      - testpulse-report.html
```

> **Tip:** Add `testpulse` to `devDependencies` (or run `npx --yes testpulse ...`) so `npx` does not prompt on fresh runners. For branch-scoped analysis on Merge Requests, add `GIT_DEPTH: 0` and `--changed-since "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"`.

### OpenAPI Security Coverage + Optional MR Markdown Comment

This example runs both quality analysis and OpenAPI `security-coverage` (`--fail-on critical --min-coverage 70`), uploads HTML artifacts, posts a pure Markdown summary note to the Merge Request using `--format markdown`, and still enforces the exit code gate.

```yaml
testpulse-security:
  stage: test
  image: node:20
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - set +e
    - npx testpulse ./e2e --format html --output testpulse-report.html
    - QUALITY_EXIT=$?
    - npx testpulse security-coverage ./e2e --openapi ./openapi.yaml --format html --output security-coverage.html --fail-on critical --min-coverage 70
    - SEC_EXIT=$?
    - set -e
    - |
      if [ -n "${GITLAB_TOKEN:-}" ] && [ -n "${CI_MERGE_REQUEST_IID:-}" ]; then
        npx testpulse ./e2e --format markdown --no-exit > report.md
        npx testpulse security-coverage ./e2e --openapi ./openapi.yaml --format markdown >> report.md
        node -e "const fs = require('fs'); process.stdout.write(JSON.stringify({ body: fs.readFileSync('report.md', 'utf8') }))" > payload.json
        curl --fail --silent --show-error --request POST \
          --header "PRIVATE-TOKEN: ${GITLAB_TOKEN}" \
          --header "Content-Type: application/json" \
          --data-binary @payload.json \
          "${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/merge_requests/${CI_MERGE_REQUEST_IID}/notes"
      fi
    - '[ "$QUALITY_EXIT" -eq 0 ] && [ "$SEC_EXIT" -eq 0 ]'
  artifacts:
    when: always
    expire_in: 14 days
    paths:
      - testpulse-report.html
      - security-coverage.html
```

---

## Azure DevOps Pipelines (`azure-pipelines.yml`)

### Quality Gate + Published HTML Artifact

Uses `NodeTool@0` (`20.x`), writes the standalone HTML report to `$(Build.ArtifactStagingDirectory)/testpulse-report.html`, fails the script task on critical issues, and publishes the artifact with `condition: succeededOrFailed()`.

```yaml
trigger:
  - main

pool:
  vmImage: ubuntu-latest

steps:
  - task: NodeTool@0
    displayName: Use Node.js 20.x
    inputs:
      versionSpec: '20.x'

  - script: |
      npx testpulse ./e2e --format html --output "$(Build.ArtifactStagingDirectory)/testpulse-report.html"
    displayName: Run Testpulse quality gate

  - task: PublishBuildArtifacts@1
    displayName: Publish Testpulse HTML report
    condition: succeededOrFailed()
    inputs:
      PathtoPublish: '$(Build.ArtifactStagingDirectory)/testpulse-report.html'
      ArtifactName: testpulse-report
      publishLocation: Container
```

### OpenAPI Security Coverage + Optional PR Thread Comment

For Pull Request builds, add `security-coverage` and post a pure Markdown summary thread using `$(System.AccessToken)` (ensure the build service has **Contribute to pull requests** permission).

```yaml
  - script: |
      npx testpulse security-coverage ./e2e --openapi ./openapi.yaml \
        --format html --output "$(Build.ArtifactStagingDirectory)/security-coverage.html" \
        --fail-on critical --min-coverage 70
    displayName: Run Testpulse security coverage gate

  - task: PublishBuildArtifacts@1
    displayName: Publish security coverage HTML report
    condition: succeededOrFailed()
    inputs:
      PathtoPublish: '$(Build.ArtifactStagingDirectory)/security-coverage.html'
      ArtifactName: testpulse-security-coverage
      publishLocation: Container

  - bash: |
      npx testpulse ./e2e --format markdown --no-exit > "$(Agent.TempDirectory)/testpulse.md"
      npx testpulse security-coverage ./e2e --openapi ./openapi.yaml --format markdown >> "$(Agent.TempDirectory)/testpulse.md"
      node -e "
        const fs = require('fs');
        const md = fs.readFileSync(process.argv[1], 'utf8');
        process.stdout.write(JSON.stringify({
          comments: [{ parentCommentId: 0, content: md, commentType: 1 }],
          status: 1
        }));
      " "$(Agent.TempDirectory)/testpulse.md" > "$(Agent.TempDirectory)/pr-thread.json"
      curl --fail --silent --show-error -X POST \
        -H "Authorization: Bearer $(System.AccessToken)" \
        -H "Content-Type: application/json" \
        --data-binary @"$(Agent.TempDirectory)/pr-thread.json" \
        "$(System.CollectionUri)$(System.TeamProject)/_apis/git/repositories/$(Build.Repository.ID)/pullRequests/$(System.PullRequest.PullRequestId)/threads?api-version=7.1"
    displayName: Post Testpulse PR comment
    condition: and(succeededOrFailed(), eq(variables['Build.Reason'], 'PullRequest'))
```

---

## Jira & Generic Markdown Reports

Because `--format markdown` emits pure CommonMark/GFM without raw HTML tags, the output can be pasted directly into Jira comments, GitLab MRs, Azure DevOps PRs, or release notes:

```bash
npx testpulse ./e2e --format markdown --output testpulse-report.md
npx testpulse security-coverage ./e2e --openapi ./openapi.yaml --format markdown --output security-coverage.md
```

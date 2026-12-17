import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'fs/promises'
import path from 'path'
import yaml from 'js-yaml'
import { computeScore } from '../../src/scoring.js'
import { escapeHtml, securityCoverageToHtml, toHtml } from '../../src/reporter/html.js'
import { escapeMdCell, securityCoverageToMarkdown, toMarkdown } from '../../src/reporter/markdown.js'
import type { SecurityCoverageReport } from '../../src/security/coverage.js'
import type { AnalysisResult } from '../../src/types.js'
import { repoRoot } from './helpers.js'

const sampleResults: AnalysisResult[] = [
  {
    file: '/repo/e2e/auth.spec.ts',
    tests: 8,
    issues: [
      {
        rule: 'no-assertion',
        severity: 'critical',
        category: 'ai-slop',
        scenarioName: 'logs user in',
        message: 'Test has no assertions',
        line: 12,
        suggestion: 'Add await expect(page.getByText("Welcome")).toBeVisible()'
      },
      {
        rule: 'no-hard-wait',
        severity: 'warning',
        category: 'ai-slop',
        message: 'Avoid page.waitForTimeout(1000)',
        line: 18,
        suggestion: 'Wait for a locator or network response instead'
      }
    ]
  },
  {
    file: '/repo/e2e/profile.spec.ts',
    tests: 4,
    issues: [
      {
        rule: 'insecure-http',
        severity: 'info',
        category: 'security-hygiene',
        message: 'Uses plain unencrypted HTTP endpoint',
        line: 5
      }
    ]
  },
  {
    file: '/repo/e2e/clean.spec.ts',
    tests: 3,
    issues: []
  },
  {
    file: '/repo/e2e/broken.spec.ts',
    tests: 0,
    issues: [],
    parseError: 'Unexpected token at line 4'
  }
]

const sampleScore = computeScore({
  tests: 15,
  files: 4,
  cleanFiles: 1,
  critical: 1,
  warning: 1,
  info: 1
})

const sampleSecurityReport: SecurityCoverageReport = {
  rows: [
    {
      verb: 'POST',
      path: '/orders',
      secured: true,
      covered: { happy: true, unauth: false, forbidden: true, 'cross-user': false, 'invalid-input': true },
      applicable: { unauth: true, forbidden: true, 'cross-user': true, 'invalid-input': true },
      testedAt: [{ file: '/repo/e2e/orders.spec.ts', line: 10, scenarioName: 'creates order' }]
    },
    {
      verb: 'GET',
      path: '/health',
      secured: false,
      covered: { happy: true, unauth: false, forbidden: false, 'cross-user': false, 'invalid-input': false },
      applicable: { unauth: false, forbidden: false, 'cross-user': false, 'invalid-input': false },
      testedAt: [{ file: '/repo/e2e/health.spec.ts', line: 3, scenarioName: 'healthcheck' }]
    }
  ],
  gaps: [
    {
      check: 'missing-unauthenticated-test',
      severity: 'critical',
      verb: 'POST',
      path: '/orders',
      line: 42,
      detail: 'POST /orders requires auth but no test calls it without a valid token and asserts 401'
    },
    {
      check: 'undocumented-endpoint-tested',
      severity: 'info',
      verb: 'GET',
      path: '/internal/debug',
      testFile: '/repo/e2e/debug.spec.ts',
      testLine: 7,
      detail: 'GET /internal/debug is exercised by tests but absent from the OpenAPI spec'
    }
  ],
  applicableChecks: 4,
  satisfiedChecks: 2,
  coveragePct: 50
}

test('escapeHtml escapes &, <, >, ", and single quote', () => {
  assert.equal(
    escapeHtml(`<script>alert("x" & 'y')</script>`),
    '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;'
  )
})

test('toHtml emits self-contained HTML5 with score card, filterable findings, suggestions, parse errors, and zero external URLs', () => {
  const html = toHtml(sampleResults, '/repo', sampleScore.score, sampleScore, {
    suppressed: 2,
    inlineSuppressed: 1,
    baseline: { existing: 5, resolved: 1, total: 6 }
  })

  assert.match(html, /^<!doctype html>/i)
  assert.match(html, /<\/html>\s*$/)
  assert.match(html, /<style>[\s\S]+<\/style>/)

  // Zero external URLs, zero eval/innerHTML/fetch
  assert.ok(!/https?:\/\//i.test(html), 'must contain no external http(s) URLs')
  assert.ok(!/(?:src|href|action)=["']?\s*https?:|url\(["']?\s*https?:|@import/i.test(html), 'must have no external resource URLs')
  assert.ok(!/\beval\s*\(/.test(html), 'must not use eval')
  assert.ok(!/\.innerHTML\b/.test(html), 'must not use innerHTML')
  assert.ok(!/\bfetch\s*\(/.test(html), 'must not call fetch')

  // Score card details
  assert.ok(html.includes(`${sampleScore.score}/100`))
  assert.ok(html.includes(`Grade ${sampleScore.grade}`))
  assert.ok(html.includes(`${sampleScore.cleanFilesPercent}%`))
  assert.ok(html.includes('1/4 file(s)'))
  assert.ok(html.includes('Baseline: 5 existing, 1 resolved (6 total)'))
  assert.ok(html.includes('Suppressed (ignores.json): 2'))
  assert.ok(html.includes('Suppressed inline: 1'))

  // Filter controls and findings
  assert.ok(html.includes('data-filter="all"'))
  assert.ok(html.includes('data-filter="critical"'))
  assert.ok(html.includes('data-filter="warning"'))
  assert.ok(html.includes('data-filter="info"'))
  assert.ok(html.includes('id="filter-search"'))
  assert.ok(html.includes('e2e/auth.spec.ts:12'))
  assert.ok(html.includes('no-assertion'))
  assert.ok(html.includes('logs user in'))
  assert.ok(html.includes('Add await expect(page.getByText(&quot;Welcome&quot;)).toBeVisible()'))

  // Parse error section
  assert.ok(html.includes('Could Not Be Analysed (1)'))
  assert.ok(html.includes('e2e/broken.spec.ts'))
  assert.ok(html.includes('Unexpected token at line 4'))
})

test('toHtml renders clean empty-findings state when there are zero issues', () => {
  const cleanResults: AnalysisResult[] = [
    { file: '/repo/e2e/a.spec.ts', tests: 10, issues: [] },
    { file: '/repo/e2e/b.spec.ts', tests: 5, issues: [] }
  ]
  const cleanScore = computeScore({ tests: 15, files: 2, cleanFiles: 2, critical: 0, warning: 0, info: 0 })
  const html = toHtml(cleanResults, '/repo', cleanScore.score, cleanScore)

  assert.ok(html.includes('100/100'))
  assert.ok(html.includes('Grade A'))
  assert.ok(html.includes('100%'))
  assert.ok(html.includes('No quality or security-hygiene issues found.'))
  assert.ok(!html.includes('Could Not Be Analysed'))
})

test('toHtml escapes malicious XSS payloads in paths, rules, scenarios, messages, suggestions, and parse errors', () => {
  const xss = `<img src=x onerror="alert('xss')"><script>alert(1)</script>`
  const evilResults: AnalysisResult[] = [
    {
      file: `/repo/e2e/${xss}.spec.ts`,
      tests: 1,
      issues: [
        {
          rule: `rule-${xss}`,
          severity: 'critical',
          scenarioName: `scenario ${xss}`,
          message: `msg ${xss}`,
          line: 3,
          suggestion: `fix ${xss}`
        }
      ],
      parseError: `err ${xss}`
    }
  ]
  const score = computeScore({ tests: 1, files: 1, cleanFiles: 0, critical: 1, warning: 0, info: 0 })
  const html = toHtml(evilResults, '/repo', score.score, score)

  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.ok(!html.includes('<img src=x'))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(html.includes('&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;'))
})

test('securityCoverageToHtml renders color matrix, testedAt hints, diff badge, risk-sorted gaps, and escapes XSS', () => {
  const xss = `<script>alert("sec")</script>`
  const evilReport: SecurityCoverageReport = {
    ...sampleSecurityReport,
    rows: [
      ...sampleSecurityReport.rows,
      {
        verb: 'DELETE',
        path: `/items/${xss}`,
        secured: true,
        covered: { happy: true, unauth: true, forbidden: false, 'cross-user': false, 'invalid-input': false },
        applicable: { unauth: true, forbidden: false, 'cross-user': true, 'invalid-input': false },
        testedAt: [{ file: `/repo/e2e/${xss}.spec.ts`, line: 9, scenarioName: `name ${xss}` }]
      }
    ],
    gaps: [
      ...sampleSecurityReport.gaps,
      {
        check: 'missing-object-level-authz-test',
        severity: 'critical',
        verb: 'DELETE',
        path: `/items/${xss}`,
        detail: `BOLA missing for ${xss}`,
        line: 88
      }
    ]
  }

  const html = securityCoverageToHtml(evilReport, '/repo/openapi.yaml', '/repo', {
    baseRef: `origin/main${xss}`,
    changedOperations: 2,
    totalOperations: 5
  })

  assert.match(html, /^<!doctype html>/i)
  assert.ok(!/https?:\/\//i.test(html))
  assert.ok(!/\beval\s*\(/.test(html))
  assert.ok(!/\.innerHTML\b/.test(html))

  assert.ok(html.includes('50%'))
  assert.ok(html.includes('2/4 applicable checks'))
  assert.ok(html.includes('cell-pass'))
  assert.ok(html.includes('cell-fail'))
  assert.ok(html.includes('cell-na'))
  assert.ok(html.includes('POST /orders'))
  assert.ok(html.includes('e2e/orders.spec.ts:10 (creates order)'))
  assert.ok(html.includes('Diff vs origin/main&lt;script&gt;alert(&quot;sec&quot;)&lt;/script&gt;: 2/5 operation(s)'))
  assert.ok(!html.includes(xss), 'raw XSS payload must never appear unescaped')
  assert.ok(html.includes('&lt;script&gt;alert(&quot;sec&quot;)&lt;/script&gt;'))
})

test('securityCoverageToHtml renders clean empty-gaps state when gaps is empty', () => {
  const cleanSec: SecurityCoverageReport = {
    rows: [
      {
        verb: 'GET',
        path: '/users',
        secured: true,
        covered: { happy: true, unauth: true, forbidden: false, 'cross-user': false, 'invalid-input': false },
        applicable: { unauth: true, forbidden: false, 'cross-user': false, 'invalid-input': false },
        testedAt: []
      }
    ],
    gaps: [],
    applicableChecks: 1,
    satisfiedChecks: 1,
    coveragePct: 100
  }

  const html = securityCoverageToHtml(cleanSec, '/repo/openapi.yaml', '/repo')
  assert.ok(html.includes('100%'))
  assert.ok(html.includes('No security coverage gaps detected.'))
})

test('escapeMdCell escapes pipes, backslashes, backticks, newlines, and angle brackets', () => {
  assert.equal(
    escapeMdCell('a\\b | `c`\r\n<script>x</script>'),
    "a\\\\b \\| 'c' &lt;script&gt;x&lt;/script&gt;"
  )
})

test('toMarkdown emits pure GFM/CommonMark with zero raw HTML tags, escapes cells, handles empty findings, and caps at 200 rows', () => {
  const md = toMarkdown(sampleResults, '/repo', sampleScore.score, sampleScore, {
    suppressed: 1,
    inlineSuppressed: 2,
    baseline: { existing: 3, resolved: 1, total: 4 }
  })

  assert.ok(!/<[a-z!/][^>]*>/i.test(md), 'must contain no raw HTML tags')
  assert.ok(md.includes(`## Testpulse Report — ${sampleScore.score}/100 (Grade ${sampleScore.grade})`))
  assert.ok(md.includes('| Severity | File | Line | Rule | Message | Suggestion |'))
  assert.ok(md.includes('`e2e/auth.spec.ts`'))
  assert.ok(md.includes('Could Not Be Analysed (1)'))
  assert.ok(md.includes('Baseline active: 3 existing issue(s) ignored, 1 resolved (4 total in baseline)'))

  // Empty findings state
  const emptyScore = computeScore({ tests: 10, files: 1, cleanFiles: 1, critical: 0, warning: 0, info: 0 })
  const emptyMd = toMarkdown([{ file: '/repo/e2e/clean.spec.ts', tests: 10, issues: [] }], '/repo', 100, emptyScore)
  assert.ok(emptyMd.includes('No quality or security-hygiene issues found.'))
  assert.ok(!emptyMd.includes('| Severity | File |'))

  // >200 findings cap
  const manyIssues = Array.from({ length: 205 }, (_, i) => ({
    rule: 'no-hard-wait',
    severity: 'warning' as const,
    message: `wait #${i} | <b>bad</b>\nnext`,
    line: i + 1
  }))
  const bigMd = toMarkdown([{ file: '/repo/e2e/many.spec.ts', tests: 205, issues: manyIssues }], '/repo', 10, sampleScore)
  assert.ok(!/<[a-z!/][^>]*>/i.test(bigMd), 'escaped HTML in cells must not leave raw HTML tags')
  assert.ok(bigMd.includes('Showing first 200 of 205 findings (5 omitted)'))
})

test('securityCoverageToMarkdown emits pure GFM matrix and gaps table without raw HTML', () => {
  const md = securityCoverageToMarkdown(sampleSecurityReport, {
    baseRef: 'origin/main',
    changedOperations: 1,
    totalOperations: 2
  })

  assert.ok(!/<[a-z!/][^>]*>/i.test(md), 'must contain no raw HTML tags')
  assert.ok(md.includes('## Testpulse Security Coverage: 50% (2/4 applicable checks)'))
  assert.ok(md.includes('**Diff vs `origin/main`:** 1/2 operation(s) changed'))
  assert.ok(md.includes('| Endpoint | Auth | 401 | 403 | BOLA | INPUT |'))
  assert.ok(md.includes('| `POST /orders` | 🔒 | ✗ | ✓ | ✗ | ✓ |'))
  assert.ok(md.includes('### Security Gaps (2: 1 critical, 0 warning, 1 info)'))

  const cleanSecMd = securityCoverageToMarkdown({ ...sampleSecurityReport, gaps: [], satisfiedChecks: 4, coveragePct: 100 })
  assert.ok(cleanSecMd.includes('No security coverage gaps detected.'))
})

test('docs/CI.md contains valid GitLab CI and Azure DevOps YAML templates with HTML artifacts, Markdown comments, and exit gates', async () => {
  const ciDoc = await readFile(path.join(repoRoot, 'docs', 'CI.md'), 'utf-8')
  assert.ok(ciDoc.includes('.gitlab-ci.yml'))
  assert.ok(ciDoc.includes('azure-pipelines.yml'))
  assert.ok(ciDoc.includes('--format html'))
  assert.ok(ciDoc.includes('--format markdown'))
  assert.ok(ciDoc.includes('when: always'))
  assert.ok(ciDoc.includes('succeededOrFailed()'))

  const yamlBlocks = [...ciDoc.matchAll(/```yaml\r?\n([\s\S]*?)```/g)].map(m => m[1])
  assert.ok(yamlBlocks.length >= 4, `expected at least 4 YAML blocks, found ${yamlBlocks.length}`)
  for (const block of yamlBlocks) {
    assert.doesNotThrow(() => yaml.load(block), `invalid YAML block:\n${block}`)
  }
})

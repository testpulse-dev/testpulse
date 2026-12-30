import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { analyzeDirectory } from '../../src/analyzer.js'
import { runAnalyse } from '../../src/commands/analyse.js'
import { runJudge } from '../../src/commands/judge.js'
import { resolveDefaultTargetPath } from '../../src/commands/shared.js'
import { parseJunitFile } from '../../src/junit.js'
import { parsePlaywrightDetailed } from '../../src/parsers/playwright.js'
import { analyzeSourceForPlayground } from '../../src/playground-engine.js'
import { securityCoverageToSarif, toJson, toSarif, toSarifUri } from '../../src/reporter/sarif.js'
import { securityCoverageToHtml, toHtml } from '../../src/reporter/html.js'
import { securityCoverageToMarkdown, toMarkdown } from '../../src/reporter/markdown.js'
import { RULE_REGISTRY } from '../../src/rule-registry.js'
import { readBaselineFile } from '../../src/utils/baseline.js'
import { loadConfig } from '../../src/utils/config.js'
import { cliRoot } from './helpers.js'

const bin = path.join(cliRoot, 'dist', 'index.js')
const srcBin = path.join(cliRoot, 'src', 'index.ts')
const tsxLoader = import.meta.resolve('tsx')

function runCli(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {}
): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, ANTHROPIC_API_KEY: '', ...env }
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

function runSrcCli(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {}
): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, ['--import', tsxLoader, srcBin, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, ANTHROPIC_API_KEY: '', ...env }
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-v062-ws4-'))
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel)
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, content, 'utf-8')
    }
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── 1. P0 Secret redaction on endpoints (normal + endpointsOnly, Karate + parser) ──

test('WS4 #1: analyzeDirectory redacts secrets in endpoint path and scenarioName for Karate and parser endpoints in both modes', async () => {
  const ghToken = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
  const awsKey = 'AKIAIOSFODNN7EXAMPLQ'
  const tpToken = 'tp_demo_0123456789abcdef0123'

  await withTempProject({
    'tests/api.spec.ts': [
      "import { test, expect } from '@playwright/test'",
      `test('calls endpoint with ${ghToken}', async ({ request }) => {`,
      `  const res = await request.get('https://user:SuperPass99@api.example.com/v1/items?token=${awsKey}')`,
      '  expect(res.status()).toBe(200)',
      '  expect(await res.json()).toEqual({ ok: true })',
      '})'
    ].join('\n'),
    'tests/orders.feature': [
      'Feature: Orders',
      `  Scenario: fetches orders with ${tpToken}`,
      `    Given url 'https://svc:TopSecret88@api.example.com'`,
      `    And path '/orders/${ghToken}'`,
      '    When method get',
      '    Then status 200',
      '    And match response.id == "#notnull"'
    ].join('\n')
  }, async (dir) => {
    for (const endpointsOnly of [false, true]) {
      const out = await analyzeDirectory(dir, { skipIgnores: true, endpointsOnly })
      assert.ok(out.endpoints.length >= 2, `endpointsOnly=${endpointsOnly}: expected >= 2 endpoints, got ${out.endpoints.length}`)
      const serialized = JSON.stringify(out.endpoints)
      for (const secret of [ghToken, awsKey, tpToken, 'SuperPass99', 'TopSecret88']) {
        assert.ok(!serialized.includes(secret), `endpointsOnly=${endpointsOnly}: secret leaked in endpoints: ${secret} -> ${serialized}`)
      }
      assert.ok(serialized.includes('[REDACTED]'), `endpointsOnly=${endpointsOnly}: expected [REDACTED] marker in endpoints`)
    }
  })
})

// ── 2. P0 Framework detection (pickFramework) ────────────────────────────────

test('WS4 #2a: Jest / Vitest-globals API tests without runner imports classify as vitest-api', async () => {
  await withTempProject({
    'tests/users.api.test.ts': [
      "describe('Users API globals', () => {",
      "  it('lists users with pagination', async () => {",
      "    const res = await fetch('/api/users?page=1')",
      '    const page = await res.json()',
      '    expect(res.status).toBeLessThan(500)',
      '    expect(page.items).toHaveLength(2)',
      '  })',
      '})'
    ].join('\n'),
    'tests/orders.spec.ts': [
      "import axios from 'axios'",
      "describe('Orders API globals in .spec.ts', () => {",
      "  test('rejects unauthenticated call', async () => {",
      '    try {',
      "      await axios.delete('/api/orders/42')",
      '    } catch (err: any) {',
      '      expect(err.response?.status).toBe(401)',
      '    }',
      '  })',
      '})'
    ].join('\n')
  }, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const files = out.results.map(r => path.basename(r.file)).sort()
    assert.deepEqual(files, ['orders.spec.ts', 'users.api.test.ts'])
    assert.ok(out.endpoints.some(e => e.verb === 'GET' && e.path.startsWith('/api/users')), `missing fetch endpoint: ${JSON.stringify(out.endpoints)}`)
    assert.ok(out.endpoints.some(e => e.verb === 'DELETE' && e.path === '/api/orders/42' && e.status === 401), `missing axios endpoint: ${JSON.stringify(out.endpoints)}`)
    const usersIssues = out.results.find(r => r.file.endsWith('users.api.test.ts'))!.issues
    assert.ok(usersIssues.some(i => i.rule === 'broad-status-assertion'), 'vitest-api quality rules must run on Jest/Vitest-globals API tests')
  })
})

test('WS4 #2b: Playwright custom-fixture tests (no @playwright/test import) classify as playwright across suffixes', async () => {
  await withTempProject({
    'fixtures.ts': "export const test = (..._args: unknown[]) => {}\nexport const expect = (..._args: unknown[]) => ({})\n",
    'e2e/checkout.e2e.ts': [
      "import { test, expect } from '../fixtures'",
      "test('checkout page', async ({ page }) => {",
      "  await page.goto('/checkout')",
      '  await page.waitForTimeout(500)',
      "  await expect(page.getByRole('heading')).toBeVisible()",
      '})'
    ].join('\n'),
    'e2e/profile.test.ts': [
      "import { test } from '../fixtures'",
      "test('uses locator without assert', async ({ app }) => {",
      "  await app.locator('.avatar').click()",
      '})'
    ].join('\n'),
    'e2e/auth.spec.js': [
      "import { test, expect } from '../fixtures'",
      "test('api fixture', async ({ request }) => {",
      "  const res = await request.get('/api/me')",
      '  expect(res.status()).toBe(401)',
      '})'
    ].join('\n'),
    'e2e/billing.pw.ts': [
      "import { test, expect } from '../fixtures'",
      "test('frame check', async ({ widget }) => {",
      "  const frame = widget.frameLocator('iframe')",
      "  await expect(frame.getByTestId('total')).toBeVisible()",
      '})'
    ].join('\n')
  }, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const files = out.results.map(r => path.basename(r.file)).sort()
    assert.deepEqual(files, ['auth.spec.js', 'billing.pw.ts', 'checkout.e2e.ts', 'profile.test.ts'])
    const checkout = out.results.find(r => r.file.endsWith('checkout.e2e.ts'))!
    assert.ok(checkout.issues.some(i => i.rule === 'no-hard-wait'))
    assert.ok(out.endpoints.some(e => e.verb === 'GET' && e.path === '/api/me' && e.status === 401))
  })
})

test('WS4 #2c: plain Jest/Vitest .spec.ts/.spec.tsx unit tests are NOT misclassified as Playwright when scanUnitTests is false', async () => {
  await withTempProject({
    'src/math.spec.ts': [
      "describe('math', () => {",
      "  it('adds two numbers', () => {",
      '    expect(1 + 2).toBe(3)',
      '  })',
      "  it('tautology in unit test', () => {",
      '    expect(true).toBe(true)',
      '  })',
      '})'
    ].join('\n'),
    'src/Button.spec.tsx': [
      "import { render, screen } from '@testing-library/react'",
      "describe('Button', () => {",
      "  it('renders label', () => {",
      '    render(<button>Save</button>)',
      "    expect(screen.getByRole('button')).toBeDefined()",
      '  })',
      '})'
    ].join('\n')
  }, async (dir) => {
    const defaultOut = await analyzeDirectory(dir, { skipIgnores: true })
    assert.deepEqual(defaultOut.results, [], `plain Jest unit .spec.ts/.spec.tsx must be skipped by default, got: ${defaultOut.results.map(r => r.file)}`)

    await mkdir(path.join(dir, '.testpulse'), { recursive: true })
    await writeFile(path.join(dir, '.testpulse', 'config.json'), JSON.stringify({ scanUnitTests: true }))
    const unitOut = await analyzeDirectory(dir, { skipIgnores: true })
    const files = unitOut.results.map(r => path.basename(r.file)).sort()
    assert.deepEqual(files, ['Button.spec.tsx', 'math.spec.ts'])
    const mathIssues = unitOut.results.find(r => r.file.endsWith('math.spec.ts'))!.issues
    assert.ok(mathIssues.some(i => i.rule === 'tautological-assertion'))
  })
})

// ── 3. P1 Subdir & Single-file ignoreFiles + maxFiles ───────────────────────

test('WS4 #3: ignoreFiles works identically from repo root, subdir, and single-file scan; AnalyzeOptions.maxFiles caps traversal', async () => {
  const badSpec = "import { test } from '@playwright/test'\ntest('empty', async () => {})\n"
  await withTempProject({
    '.testpulse/config.json': JSON.stringify({ ignoreFiles: ['e2e/legacy/**'] }),
    'e2e/legacy/old.spec.ts': badSpec,
    'e2e/active/new.spec.ts': badSpec
  }, async (dir) => {
    const fromRoot = await analyzeDirectory(dir, { skipIgnores: true })
    assert.deepEqual(fromRoot.results.map(r => path.basename(r.file)), ['new.spec.ts'])

    const fromSubdir = await analyzeDirectory(path.join(dir, 'e2e'), { skipIgnores: true })
    assert.deepEqual(fromSubdir.results.map(r => path.basename(r.file)), ['new.spec.ts'], 'subdir scan must match ignoreFiles relative to config root')

    const fromSingleIgnored = await analyzeDirectory(path.join(dir, 'e2e', 'legacy', 'old.spec.ts'), { skipIgnores: true })
    assert.deepEqual(fromSingleIgnored.results, [], 'single-file scan of ignored file must return empty results')

    const fromSingleActive = await analyzeDirectory(path.join(dir, 'e2e', 'active', 'new.spec.ts'), { skipIgnores: true })
    assert.equal(fromSingleActive.results.length, 1)
  })

  // maxFiles cap forwarded to walkFiles
  await withTempProject({
    'a.spec.ts': badSpec,
    'b.spec.ts': badSpec,
    'c.spec.ts': badSpec,
    'd.spec.ts': badSpec
  }, async (dir) => {
    const capped = await analyzeDirectory(dir, { skipIgnores: true, maxFiles: 2 })
    assert.equal(capped.results.length, 2)
  })
})

// ── 4. P0 Complete skipped-describe pruning in playwright.ts ────────────────

test('WS4 #4: playwright.ts prunes entire subtrees of skipped describe blocks across ALL AST rules', () => {
  const src = `
    import { test, expect } from '@playwright/test'

    test.describe.skip('skipped suite', () => {
      test.setTimeout(90000)
      test.only('t', async ({ page }) => {
        page.click('.btn-primary')
        await page.waitForTimeout(1000)
        try { await page.goto('/') } catch {}
        expect(true).toBe(true)
        const res = await page.request.get('/x')
        expect(res.status()).toBeLessThan(500)
      })
    })

    test.describe.fixme('fixme suite', () => {
      test('x', async ({ page }) => {
        await page.route('**/api/u', route => route.fulfill({ status: 200, json: [] }))
        page.goto('/u')
        await expect(page.getByText('U')).toBeVisible()
      })
    })

    xdescribe('xdescribe suite', () => {
      test('a', async ({ page }) => {
        page.click('.legacy')
        try { await page.goto('/legacy') } catch {}
      })
    })

    test.describe('active suite', () => {
      test('active missing await', async ({ page }) => {
        page.click('#save')
        await expect(page.getByText('Saved')).toBeVisible()
      })
    })
  `
  const out = parsePlaywrightDetailed(src, 'skipped-all.spec.ts')
  assert.equal(out.testCount, 1)
  assert.deepEqual(out.issues.map(i => i.rule), ['missing-await'])
  assert.ok(out.issues[0].line >= 31, `expected only active suite issue, got line ${out.issues[0].line}`)
})

// ── 6a. CLI analyse.ts DX: --min-score, --fail-on, 100% parseError, zero-arg default ──

test('WS4 #6a: analyse CLI --min-score, --fail-on, 100% parseError exit 2, zero-arg default path, and help docs', async () => {
  const warningOnlySpec = [
    "import { test, expect } from '@playwright/test'",
    "test('warns on hard wait', async ({ page }) => {",
    '  await page.waitForTimeout(500)',
    "  await expect(page.getByText('ok')).toBeVisible()",
    '})'
  ].join('\n')

  await withTempProject({
    'tests/warn.spec.ts': warningOnlySpec
  }, async (dir) => {
    // Zero-arg default falls back to `.` when ./e2e does not exist
    const zeroArg = runCli([], dir)
    assert.equal(zeroArg.code, 0, zeroArg.out + zeroArg.err)
    assert.match(zeroArg.out, /warn\.spec\.ts/)

    // --fail-on critical (default): warning-only exits 0; --fail-on warning: exits 1; --no-exit overrides to 0
    assert.equal(runCli(['tests', '--fail-on', 'critical'], dir).code, 0)
    const failWarn = runCli(['tests', '--fail-on', 'warning'], dir)
    assert.equal(failWarn.code, 1)
    assert.match(failWarn.err, /--fail-on warning/i)
    assert.equal(runCli(['tests', '--fail-on', 'warning', '--no-exit'], dir).code, 0)
    assert.equal(runCli(['tests', '--fail-on', 'bogus'], dir).code, 2)

    // --min-score: warning-only scores 90/100 -> passes 90, fails 95, invalid exits 2
    assert.equal(runCli(['tests', '--min-score', '90'], dir).code, 0)
    const belowMin = runCli(['tests', '--min-score', '95'], dir)
    assert.equal(belowMin.code, 1)
    assert.match(belowMin.err, /--min-score 95/)
    assert.equal(runCli(['tests', '--min-score', '95', '--no-exit'], dir).code, 0)
    for (const bad of ['-1', '101', 'abc', '']) {
      assert.equal(runCli(['tests', '--min-score', bad], dir).code, 2, `expected exit 2 for --min-score=${bad}`)
    }
  })

  // Zero-arg prefers ./e2e when ./e2e exists
  await withTempProject({
    'e2e/in-e2e.spec.ts': "import { test, expect } from '@playwright/test'\ntest('inside e2e', async () => { expect(1 + 1).toBe(2) })\n",
    'other/outside.spec.ts': "import { test } from '@playwright/test'\ntest('outside e2e critical', async () => {})\n"
  }, async (dir) => {
    const res = runCli([], dir)
    assert.equal(res.code, 0, 'zero-arg with ./e2e present must scan ./e2e (clean), not other/ (critical)')
    assert.match(res.out, /Scanned 1 files/)
  })

  // 100% parseError fails closed with exit 2 (even with --min-score), unless --no-exit
  await withTempProject({
    'e2e/broken.spec.ts': "import { test } from '@playwright/test'\ntest('broken', async () => { const x = \n"
  }, async (dir) => {
    const res = runCli(['e2e'], dir)
    assert.equal(res.code, 2, `expected exit 2 on 100% parseError, got ${res.code}: ${res.out} ${res.err}`)
    assert.equal(runCli(['e2e', '--min-score', '80'], dir).code, 2, '100% parseError takes precedence over --min-score')
    assert.equal(runCli(['e2e', '--no-exit'], dir).code, 0)
  })

  // Help documents new flags and subcommand
  const help = runCli(['--help'], cliRoot)
  assert.equal(help.code, 0)
  for (const snippet of ['--min-score', '--fail-on', 'testpulse rules', '--version']) {
    assert.ok(help.out.includes(snippet), `missing "${snippet}" in --help`)
  }
})

// ── 6b. CLI `testpulse rules` subcommand ────────────────────────────────────

test('WS4 #6b: testpulse rules lists, filters, formats JSON/text, and rejects invalid arguments', () => {
  const allJson = runCli(['rules', '--format', 'json'], cliRoot)
  assert.equal(allJson.code, 0, allJson.err)
  const parsed = JSON.parse(allJson.out) as { count: number; rules: Array<{ id: string; category: string; frameworks: string[] }> }
  assert.equal(parsed.count, Object.keys(RULE_REGISTRY).length)
  assert.equal(parsed.rules.length, parsed.count)

  const filtered = runCli(['rules', '--framework', 'playwright', '--category', 'security-hygiene', '--format', 'json'], cliRoot)
  assert.equal(filtered.code, 0, filtered.err)
  const fDoc = JSON.parse(filtered.out) as { count: number; rules: Array<{ id: string; category: string; frameworks: string[] }> }
  assert.ok(fDoc.count > 0)
  for (const r of fDoc.rules) {
    assert.equal(r.category, 'security-hygiene')
    assert.ok(r.frameworks.includes('playwright'))
  }

  const text = runCli(['rules', '--framework', 'karate'], cliRoot)
  assert.equal(text.code, 0, text.err)
  assert.match(text.out, /karate-no-assertion/)

  const help = runCli(['rules', '--help'], cliRoot)
  assert.equal(help.code, 0)
  assert.match(help.out, /Usage: testpulse rules/)

  assert.equal(runCli(['rules', '--framework', 'unknown-fw'], cliRoot).code, 2)
  assert.equal(runCli(['rules', '--category', 'unknown-cat'], cliRoot).code, 2)
  assert.equal(runCli(['rules', '--format', 'yaml'], cliRoot).code, 2)
  assert.equal(runCli(['rules', 'stray-arg'], cliRoot).code, 2)
})

// ── 6c. utils/config.ts unknown top-level key warnings ──────────────────────

test('WS4 #6c: loadConfig warns on unknown top-level keys while silently allowing $schema and valid keys', async () => {
  await withTempProject({
    '.testpulse/config.json': JSON.stringify({
      $schema: 'https://testpulse.dev/schema/config.json',
      rules: {},
      ignoreFiles: [],
      productionDomains: [],
      requireIgnoreReason: false,
      scanUnitTests: false,
      ignoreFilez: ['typo/**'],
      extraUnknown: 123
    })
  }, async (dir) => {
    const resolved = await loadConfig(dir)
    assert.ok(resolved.configWarnings.some(w => w.includes('ignoreFilez')), `expected warning for ignoreFilez: ${resolved.configWarnings}`)
    assert.ok(resolved.configWarnings.some(w => w.includes('extraUnknown')), `expected warning for extraUnknown: ${resolved.configWarnings}`)
    assert.ok(!resolved.configWarnings.some(w => w.includes('$schema')), `$schema must not trigger a warning: ${resolved.configWarnings}`)
  })
})

// ── 6d. utils/baseline.ts symlink alignment ─────────────────────────────────

test('WS4 #6d: readBaselineFile follows symlinks in local CLI mode while rejecting symlinks/escapes under rootBoundary', async () => {
  await withTempProject({
    'shared/baseline.json': JSON.stringify({
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      count: 1,
      entries: [{ fingerprint: 'abc123def456', rule: 'no-assertion', file: 'e2e/a.spec.ts' }]
    }),
    'project/e2e/a.spec.ts': "import { test } from '@playwright/test'\ntest('empty', async () => {})\n"
  }, async (dir) => {
    const sharedFile = path.join(dir, 'shared', 'baseline.json')
    const projectDir = path.join(dir, 'project')
    const linkDir = path.join(projectDir, '.testpulse')
    const linkFile = path.join(linkDir, 'baseline.json')
    await mkdir(linkDir, { recursive: true })
    await symlink(sharedFile, linkFile)

    // Local CLI mode (no rootBoundary): follows symlink cleanly
    const loaded = await readBaselineFile(linkFile)
    assert.equal(loaded?.entries.length, 1)
    assert.equal(loaded?.entries[0].fingerprint, 'abc123def456')

    // Bounded mode (MCP/API): rejects symlink escaping rootBoundary
    await assert.rejects(
      () => readBaselineFile(linkFile, { rootBoundary: projectDir }),
      /not a regular file|escapes/i
    )
  })
})

// ── 6e. commands/audit-mcp.ts strict args & stray positionals ───────────────

test('WS4 #6e: audit-mcp rejects stray positional arguments and unknown flags with exit 2', () => {
  const stray = runCli(['audit-mcp', '--url', 'https://example.com/mcp', 'unexpected-arg'], cliRoot)
  assert.equal(stray.code, 2)
  assert.match(stray.err, /Unexpected extra argument/i)

  const unknownFlag = runCli(['audit-mcp', '--bogus-flag'], cliRoot)
  assert.equal(unknownFlag.code, 2)
  assert.match(unknownFlag.err, /Invalid arguments/i)
})

// ── 6f. commands/judge.ts expanded test file matching (*.cy.*, *.e2e.*) ─────

test('WS4 #6f: judge discovers *.cy.ts and *.e2e.ts files in addition to *.spec.ts / *.test.ts / *.feature', async () => {
  await withTempProject({
    'cypress/e2e/orders.cy.ts': [
      "describe('orders', () => {",
      "  it('creates order', () => {",
      "    cy.visit('/orders')",
      "    cy.get('h1').should('be.visible')",
      '  })',
      '})'
    ].join('\n'),
    'tests/login.e2e.ts': [
      "import { test, expect } from '@playwright/test'",
      "test('logs in', async ({ page }) => {",
      "  await page.goto('/login')",
      "  await expect(page.getByRole('heading')).toBeVisible()",
      '})'
    ].join('\n')
  }, async (dir) => {
    const judgedFiles: string[] = []
    const origFetch = globalThis.fetch
    const origExitCode = process.exitCode
    const origKey = process.env.ANTHROPIC_API_KEY
    const origProvider = process.env.TESTPULSE_JUDGE_PROVIDER
    const origBase = process.env.TESTPULSE_JUDGE_BASE_URL
    try {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key'
      process.env.TESTPULSE_JUDGE_PROVIDER = 'anthropic'
      process.env.TESTPULSE_JUDGE_BASE_URL = 'https://api.anthropic.com'
      process.exitCode = undefined

      globalThis.fetch = async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}'))
        const usr = String(parsed.messages?.[0]?.content ?? '')
        const pathMatch = /<test_file path="([^"]+)">/.exec(usr)
        if (pathMatch) judgedFiles.push(pathMatch[1])
        const names = [...usr.matchAll(/^- "(.+)" \(line \d+\)$/gm)].map(m => m[1])
        return new Response(JSON.stringify({
          content: [{
            type: 'tool_use',
            name: 'report_evaluations',
            input: {
              evaluations: names.map(n => ({
                test_name: n,
                score: 4,
                verifies_stated_behavior: 'yes',
                would_catch_regression: true,
                missing_cases: [],
                reasoning: 'ok'
              }))
            }
          }]
        }), { status: 200 })
      }

      await runJudge([dir, '--no-cache'])
      assert.equal(process.exitCode, undefined)
      assert.deepEqual(judgedFiles.sort(), ['login.e2e.ts', 'orders.cy.ts'])
    } finally {
      globalThis.fetch = origFetch
      process.exitCode = origExitCode
      if (origKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = origKey
      if (origProvider === undefined) delete process.env.TESTPULSE_JUDGE_PROVIDER
      else process.env.TESTPULSE_JUDGE_PROVIDER = origProvider
      if (origBase === undefined) delete process.env.TESTPULSE_JUDGE_BASE_URL
      else process.env.TESTPULSE_JUDGE_BASE_URL = origBase
    }
  })
})

// ── 7a. reporter/sarif.ts cross-drive Windows URIs ──────────────────────────

test('WS4 #7a: SARIF emits valid file:/// URIs for cross-drive Windows paths while keeping same-drive and POSIX relative', () => {
  const crossDrive = toSarif(
    [{ file: 'D:\\specs\\my test #1.spec.ts', issues: [{ rule: 'no-assertion', severity: 'critical', message: 'm', line: 1 }] }],
    'C:\\repo'
  )
  assert.equal(
    crossDrive.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    'file:///D:/specs/my%20test%20%231.spec.ts'
  )

  const sameDrive = toSarif(
    [{ file: 'C:\\repo\\e2e\\login.spec.ts', issues: [{ rule: 'no-assertion', severity: 'critical', message: 'm', line: 1 }] }],
    'C:\\repo'
  )
  assert.equal(
    sameDrive.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    'e2e/login.spec.ts'
  )

  const secCrossDrive = securityCoverageToSarif(
    {
      rows: [],
      gaps: [{
        check: 'missing-unauthenticated-test',
        severity: 'critical',
        verb: 'GET',
        path: '/orders',
        detail: 'missing 401',
        line: 10
      }],
      applicableChecks: 1,
      satisfiedChecks: 0,
      coveragePct: 0
    },
    'D:\\specs\\openapi.yaml',
    'C:\\repo'
  )
  assert.equal(
    secCrossDrive.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    'file:///D:/specs/openapi.yaml'
  )
})

// ── 7b. playground-engine.ts category backfill & scenarioName redaction ─────

test('WS4 #7b: playground-engine populates issue.category from RULE_REGISTRY and redacts secrets in scenarioName', () => {
  const ghToken = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'

  const pwRes = analyzeSourceForPlayground(
    "import { test } from '@playwright/test'\ntest('empty', async ({ page }) => { await page.waitForTimeout(500) })\n",
    { framework: 'playwright' }
  )
  assert.ok(pwRes.issues.length > 0)
  for (const issue of pwRes.issues) {
    assert.equal(issue.category, RULE_REGISTRY[issue.rule]?.category, `missing category for ${issue.rule}`)
  }

  const karateRes = analyzeSourceForPlayground([
    'Feature: Auth',
    `  Scenario: empty check with ${ghToken}`,
    "    Given url 'https://api.example.com'",
    '    When method get'
  ].join('\n'), { framework: 'karate' })
  const withScenario = karateRes.issues.filter(i => i.scenarioName)
  assert.ok(withScenario.length > 0, 'expected Karate issue with scenarioName')
  for (const issue of withScenario) {
    assert.equal(issue.category, RULE_REGISTRY[issue.rule]?.category, `missing category for ${issue.rule}`)
    assert.ok(!issue.scenarioName!.includes(ghToken), `scenarioName leaked secret: ${issue.scenarioName}`)
    assert.ok(issue.scenarioName!.includes('[REDACTED]'), `expected [REDACTED] in scenarioName: ${issue.scenarioName}`)
  }
})

// ── 8. R2 Audit Remediation: analyzer, CLI DX, SARIF, JUnit, strip-dist-comments ─

test('R2 #8a: pickFramework recognizes @playwright/experimental-ct-*, POM fixtures, chained modifiers, broken e2e/pw/spec.js, and avoids Jest-globals FPs', async () => {
  await withTempProject({
    'fixtures.ts': [
      "import { test as base } from '@playwright/test'",
      'export const test = base.extend<{ checkoutPage: { open(): Promise<void> } }>({})',
      "export { expect } from '@playwright/test'"
    ].join('\n'),
    'e2e/ct.spec.tsx': [
      "import { test, expect } from '@playwright/experimental-ct-react'",
      "test('mounts button', async ({ mount }) => {",
      '  const c = await mount(<button>Go</button>)',
      '  await expect(c).toBeVisible()',
      '})'
    ].join('\n'),
    'e2e/checkout.spec.ts': [
      "import { test, expect } from '../fixtures'",
      "test('POM fixture only', async ({ checkoutPage }) => {",
      '  await checkoutPage.open()',
      '  await expect(checkoutPage).toBeDefined()',
      '})'
    ].join('\n'),
    'e2e/serial-suite.ts': [
      "import { test, expect } from '@playwright/test'",
      "test.describe.serial('ordered', () => {",
      "  test.concurrent('step', async ({ page }) => { await page.goto('/'); expect(1).toBe(1) })",
      '})'
    ].join('\n'),
    'e2e/broken.e2e.ts': "test('broken e2e', async () => { const x = \n",
    'e2e/broken.spec.js': "test('broken spec js', async () => { const x = \n",
    'e2e/broken.pw.ts': "test('broken pw', async () => { const x = \n",
    'src/paginate.spec.ts': [
      '// checks browser compatibility',
      "describe('paginate', () => {",
      "  it('computes next page', () => {",
      '    const page = paginate()',
      '    if (page.hasNext) expect(page.items).toHaveLength(2)',
      '  })',
      '})'
    ].join('\n'),
    'src/rtl-globals.spec.tsx': [
      "describe('Modal', () => {",
      "  it('renders close button', () => {",
      "    expect(screen.getByRole('button')).toBeDefined()",
      '  })',
      '})'
    ].join('\n')
  }, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const byName = new Map(out.results.map(r => [path.basename(r.file), r]))

    assert.ok(byName.has('ct.spec.tsx'), '@playwright/experimental-ct-react must be recognized')
    assert.ok(byName.has('checkout.spec.ts'), 'custom POM fixture spec must be recognized')
    assert.ok(byName.has('serial-suite.ts'), 'non-test-suffix file with test.describe.serial must be recognized')
    for (const broken of ['broken.e2e.ts', 'broken.spec.js', 'broken.pw.ts']) {
      assert.ok(byName.get(broken)?.parseError, `${broken} must surface as parseError instead of silent null`)
    }
    assert.ok(!byName.has('paginate.spec.ts'), 'Jest-globals pagination + browser comment must NOT misclassify as Playwright')
    assert.ok(!byName.has('rtl-globals.spec.tsx'), 'Jest-globals screen.getByRole must NOT misclassify as Playwright')
  })
})

test('R2 #8b: maxFiles sets truncated=true, prevents false staleIgnoreFingerprints, and caps onlyFiles', async () => {
  const badSpec = "import { test } from '@playwright/test'\ntest('empty', async () => {})\n"
  await withTempProject({
    '.testpulse/ignores.json': JSON.stringify({
      ignores: [{ fingerprint: 'deadbeef1234', rule: 'no-assertion', file: 'z.spec.ts', reason: 'legacy' }]
    }),
    'a.spec.ts': badSpec,
    'b.spec.ts': badSpec,
    'c.spec.ts': badSpec,
    'd.spec.ts': badSpec
  }, async (dir) => {
    const capped = await analyzeDirectory(dir, { maxFiles: 2 })
    assert.equal(capped.truncated, true)
    assert.deepEqual(capped.staleIgnoreFingerprints, [], 'truncated scan must NOT emit false staleIgnoreFingerprints')

    const full = await analyzeDirectory(dir, { maxFiles: 20 })
    assert.equal(full.truncated, false)
    assert.deepEqual(full.staleIgnoreFingerprints, ['deadbeef1234'])

    const onlyCapped = await analyzeDirectory(dir, {
      onlyFiles: ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'].map(f => path.join(dir, f)),
      maxFiles: 2
    })
    assert.equal(onlyCapped.results.length, 2)
    assert.equal(onlyCapped.truncated, true)
  })
})

test('R2 #8c: auto-discovered .testpulse/baseline.json rejects escaping symlinks fail-closed while explicit --baseline still works', async () => {
  await withTempProject({
    'outside/baseline.json': JSON.stringify({
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      count: 0,
      entries: []
    }),
    'repo/e2e/a.spec.ts': "import { test, expect } from '@playwright/test'\ntest('ok', async () => { expect(1 + 1).toBe(2) })\n"
  }, async (dir) => {
    const repoDir = path.join(dir, 'repo')
    const outsideFile = path.join(dir, 'outside', 'baseline.json')
    const linkDir = path.join(repoDir, '.testpulse')
    const linkFile = path.join(linkDir, 'baseline.json')
    await mkdir(linkDir, { recursive: true })
    await symlink(outsideFile, linkFile)

    const autoRes = runSrcCli(['e2e'], repoDir)
    assert.equal(autoRes.code, 2, `auto-discovered symlink baseline must exit 2, got ${autoRes.code}: ${autoRes.out} ${autoRes.err}`)

    const explicitRes = runSrcCli(['e2e', '--baseline', linkFile], repoDir)
    assert.equal(explicitRes.code, 0, `explicit --baseline must remain allowed: ${explicitRes.out} ${explicitRes.err}`)
  })
})

test('R2 #9: analyse -v/--version, resolveDefaultTargetPath, rules category list, SARIF UNC & redaction, JUnit clamp, and strip-dist-comments.mjs', async () => {
  const pkg = JSON.parse(await readFile(path.join(cliRoot, 'package.json'), 'utf-8')) as { version: string }

  // 1. runAnalyse supports -v / --version
  const logged: string[] = []
  const origLog = console.log
  try {
    console.log = (...args: unknown[]) => { logged.push(args.join(' ')) }
    await runAnalyse(['--version'])
    await runAnalyse(['-v'])
  } finally {
    console.log = origLog
  }
  assert.deepEqual(logged, [pkg.version, pkg.version])

  const posVer = runSrcCli(['./e2e', '--version'], cliRoot)
  assert.equal(posVer.code, 0, posVer.err)
  assert.equal(posVer.out.trim(), pkg.version)

  // 2. resolveDefaultTargetPath checks directory (not file) and falls back to '.'
  await withTempProject({ 'e2e/a.spec.ts': '' }, async (dir) => {
    assert.equal(resolveDefaultTargetPath(dir), './e2e')
  })
  await withTempProject({ 'e2e': 'not a directory' }, async (dir) => {
    assert.equal(resolveDefaultTargetPath(dir), '.')
  })
  await withTempProject({ 'tests/a.spec.ts': '' }, async (dir) => {
    assert.equal(resolveDefaultTargetPath(dir), '.')
  })

  // 3. `testpulse rules --category security-coverage` rejected with exit 2
  const badCat = runSrcCli(['rules', '--category', 'security-coverage'], cliRoot)
  assert.equal(badCat.code, 2, `security-coverage category should exit 2, got ${badCat.code}: ${badCat.out}`)

  // 4. SARIF Windows UNC paths & defense-in-depth redaction
  assert.equal(
    toSarifUri('\\\\server\\share\\repo', '\\\\server\\share\\repo\\e2e\\login.spec.ts'),
    'e2e/login.spec.ts'
  )
  assert.equal(
    toSarifUri('C:\\repo', '\\\\server\\share\\specs\\my test.spec.ts'),
    'file://server/share/specs/my%20test.spec.ts'
  )
  assert.equal(
    toSarifUri('\\\\serverA\\share\\repo', '\\\\serverB\\share\\a.spec.ts'),
    'file://serverB/share/a.spec.ts'
  )

  const ghToken = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
  const rawResults = [{
    file: '/repo/e2e/a.spec.ts',
    issues: [{
      rule: 'no-assertion',
      severity: 'critical' as const,
      message: `leaked ${ghToken}`,
      suggestion: `remove ${ghToken}`,
      scenarioName: `scenario ${ghToken}`,
      line: 3
    }],
    parseError: `syntax fail near ${ghToken}`
  }]
  const sarifJson = JSON.stringify(toSarif(rawResults, '/repo'))
  assert.ok(!sarifJson.includes(ghToken), 'toSarif must redact secrets defense-in-depth')
  assert.ok(sarifJson.includes('[REDACTED]'))

  const jsonDocStr = JSON.stringify(toJson(rawResults, '/repo', 50))
  assert.ok(!jsonDocStr.includes(ghToken), 'toJson must redact secrets defense-in-depth across message/suggestion/scenarioName/parseError')

  // 5. JUnit clamps negative durationMs to 0
  await withTempProject({
    'junit.xml': '<testsuite name="s"><testcase name="clock skew" time="-1.25"/></testsuite>'
  }, async (dir) => {
    const parsed = await parseJunitFile(path.join(dir, 'junit.xml'))
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].durationMs, 0)
  })

  // 6. strip-dist-comments.mjs strips comments & sourceMappingURL, preserves shebang, regexes, strings, templates, and ignores .d.ts
  await withTempProject({
    'index.js': [
      '#!/usr/bin/env node',
      '// leading comment',
      '/* block comment */',
      'export const re1 = /\\/\\* not a comment \\*\\//g;',
      'export const re2 = /https?:\\/\\//i;',
      'export const str = "http://example.com /* keep */";',
      'export const tpl = `// keep ${/* strip */ 1 + 2} /* keep */\n\n\n  trailing   \n`;',
      'export const div = 10 / 2; // trailing',
      '//# sourceMappingURL=index.js.map'
    ].join('\n'),
    'analyzer.d.ts': '/** JSDoc must stay untouched */\nexport declare function f(): void;\n'
  }, async (dir) => {
    const scriptPath = path.join(cliRoot, 'scripts', 'strip-dist-comments.mjs')
    const r = spawnSync(process.execPath, [scriptPath, dir], { encoding: 'utf-8', shell: false })
    assert.equal(r.status, 0, r.stderr)

    const strippedJs = await readFile(path.join(dir, 'index.js'), 'utf-8')
    const untouchedDts = await readFile(path.join(dir, 'analyzer.d.ts'), 'utf-8')

    assert.ok(strippedJs.startsWith('#!/usr/bin/env node\n'), 'shebang must be preserved')
    assert.ok(!strippedJs.includes('leading comment'))
    assert.ok(!strippedJs.includes('block comment'))
    assert.ok(!strippedJs.includes('// trailing'))
    assert.ok(!strippedJs.includes('/* strip */'))
    assert.ok(!strippedJs.includes('sourceMappingURL'))
    assert.ok(strippedJs.includes('/\\/\\* not a comment \\*\\//g'), 'regex with /* */ must stay intact')
    assert.ok(strippedJs.includes('/https?:\\/\\//i'), 'regex with // must stay intact')
    assert.ok(strippedJs.includes('"http://example.com /* keep */"'), 'string literal must stay intact')
    assert.ok(strippedJs.includes('// keep ${'), 'template text must stay intact')
    assert.ok(strippedJs.includes('/* keep */\n\n\n  trailing   \n`'), 'multi-line template literal whitespace and blank lines must stay byte-for-byte intact')
    assert.ok(untouchedDts.includes('/** JSDoc must stay untouched */'), '.d.ts files must not be modified')

    // Verify valid JS syntax via node --check
    const checkSyntax = spawnSync(process.execPath, ['--check', path.join(dir, 'index.js')], { encoding: 'utf-8', shell: false })
    assert.equal(checkSyntax.status, 0, `stripped JS syntax invalid: ${checkSyntax.stderr}\n${strippedJs}`)
  })
})

test('R2-polish #1/#6b/#6c/#6d: package.json test parity, baseline --prune rootBoundary, CJS require fixtures & depth cache, and HTML/Markdown redaction', async () => {
  // #1: packages/cli/package.json test script cleans, compiles, and strips dist comments before running tests
  const pkg = JSON.parse(await readFile(path.join(cliRoot, 'package.json'), 'utf-8')) as {
    scripts: Record<string, string>
  }
  assert.equal(
    pkg.scripts.test,
    'node scripts/clean.mjs && tsc && node scripts/strip-dist-comments.mjs && node scripts/run-tests.mjs'
  )

  // #6b: baseline --prune rejects auto-discovered escaping symlink while explicit --output remains allowed
  await withTempProject({
    'outside/baseline.json': JSON.stringify({
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      count: 0,
      entries: []
    }),
    'repo/e2e/a.spec.ts': "import { test, expect } from '@playwright/test'\ntest('ok', async () => { expect(1 + 1).toBe(2) })\n"
  }, async (dir) => {
    const repoDir = path.join(dir, 'repo')
    const outsideFile = path.join(dir, 'outside', 'baseline.json')
    const linkDir = path.join(repoDir, '.testpulse')
    const linkFile = path.join(linkDir, 'baseline.json')
    await mkdir(linkDir, { recursive: true })
    await symlink(outsideFile, linkFile)

    const autoPrune = runSrcCli(['baseline', 'e2e', '--prune'], repoDir)
    assert.equal(autoPrune.code, 2, `auto-discovered symlink baseline --prune must exit 2, got ${autoPrune.code}: ${autoPrune.out} ${autoPrune.err}`)

    const explicitPrune = runSrcCli(['baseline', 'e2e', '--prune', '--output', linkFile], repoDir)
    assert.equal(explicitPrune.code, 0, `explicit --output baseline --prune must succeed: ${explicitPrune.out} ${explicitPrune.err}`)
  })

  // #6c: CommonJS require('./fixtures') AND 3-hop chain does not poison fixtureCache for shallower direct import
  await withTempProject({
    'pw-base.ts': "export { test, expect } from '@playwright/test'\n",
    'f3.ts': "export { test, expect } from './pw-base'\n",
    'f2.ts': "export { test, expect } from './f3'\n",
    'f1.ts': "export { test, expect } from './f2'\n",
    'cjs-base.js': "const pw = require('@playwright/test')\nmodule.exports = { test: pw.test, expect: pw.expect }\n",
    'e2e/a-deep-chain.spec.ts': [
      "import { test, expect } from '../f1'",
      "test('3 hops away', async ({ checkoutPage }) => {",
      '  await checkoutPage.open()',
      '  expect(1).toBe(1)',
      '})'
    ].join('\n'),
    'e2e/z-direct-f3.spec.ts': [
      "import { test, expect } from '../f3'",
      "test('direct f3 after deep chain', async ({ checkoutPage }) => {",
      '  await checkoutPage.open()',
      '  expect(1).toBe(1)',
      '})'
    ].join('\n'),
    'e2e/z-direct-f2.spec.ts': [
      "import { test, expect } from '../f2'",
      "test('direct f2 after deep chain', async ({ checkoutPage }) => {",
      '  await checkoutPage.open()',
      '  expect(1).toBe(1)',
      '})'
    ].join('\n'),
    'e2e/cjs.spec.js': [
      "const { test, expect } = require('../cjs-base')",
      "test('cjs fixture test', async ({ checkoutPage }) => {",
      '  await checkoutPage.open()',
      '  expect(1).toBe(1)',
      '})'
    ].join('\n')
  }, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const names = out.results.map(r => path.basename(r.file)).sort()
    assert.ok(names.includes('z-direct-f3.spec.ts'), `f3 must not be cache-poisoned by 3-hop chain, got ${JSON.stringify(names)}`)
    assert.ok(names.includes('z-direct-f2.spec.ts'), `f2 must not be cache-poisoned by 3-hop chain, got ${JSON.stringify(names)}`)
    assert.ok(names.includes('cjs.spec.js'), `CommonJS require('../cjs-base') must be recognized, got ${JSON.stringify(names)}`)
  })

  // #6d: html.ts & markdown.ts defense-in-depth redactSecrets on message, suggestion, scenarioName, parseError, and security coverage
  const ghToken = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
  const rawResults = [{
    file: '/repo/e2e/a.spec.ts',
    issues: [{
      rule: 'no-assertion',
      severity: 'critical' as const,
      message: `leaked ${ghToken}`,
      suggestion: `remove ${ghToken}`,
      scenarioName: `scenario ${ghToken}`,
      line: 3
    }],
    parseError: `syntax fail near ${ghToken}`
  }]
  const scoreDetails = {
    score: 50,
    grade: 'D' as const,
    version: 2,
    tests: 1,
    cleanFilesPercent: 0,
    findingsPer100Tests: 100
  }
  const html = toHtml(rawResults, '/repo', 50, scoreDetails)
  assert.ok(!html.includes(ghToken), 'toHtml must redact secrets across message/suggestion/scenarioName/parseError/data-search')
  assert.ok(html.includes('[REDACTED]'))

  const md = toMarkdown(rawResults, '/repo', 50, scoreDetails)
  assert.ok(!md.includes(ghToken), 'toMarkdown must redact secrets across message/suggestion/scenarioName/parseError')
  assert.ok(md.includes('\\[REDACTED\\]'))

  const secRep = {
    rows: [{
      verb: 'GET',
      path: '/orders',
      secured: true,
      applicable: { unauth: true, forbidden: false, 'cross-user': false, 'invalid-input': false },
      covered: { unauth: false, forbidden: false, 'cross-user': false, 'invalid-input': false },
      testedAt: [{ file: '/repo/e2e/a.spec.ts', line: 10, scenarioName: `uses ${ghToken}`, kinds: ['happy' as const] }]
    }],
    gaps: [{
      check: 'missing-unauthenticated-test' as const,
      severity: 'critical' as const,
      verb: 'GET',
      path: '/orders',
      detail: `missing 401 for ${ghToken}`,
      line: 10
    }],
    applicableChecks: 1,
    satisfiedChecks: 0,
    coveragePct: 0
  }
  const secHtml = securityCoverageToHtml(secRep, '/repo/openapi.yaml', '/repo')
  assert.ok(!secHtml.includes(ghToken), 'securityCoverageToHtml must redact detail and scenarioName')
  const secMd = securityCoverageToMarkdown(secRep)
  assert.ok(!secMd.includes(ghToken), 'securityCoverageToMarkdown must redact detail')
})

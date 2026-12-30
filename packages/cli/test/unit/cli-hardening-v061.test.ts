import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { parse } from '@typescript-eslint/typescript-estree'
import { analyzeDirectory } from '../../src/analyzer.js'
import { detectProjectLayout, renderWorkflowYaml } from '../../src/commands/init.js'
import { escapeMdCell, toMarkdown } from '../../src/reporter/markdown.js'
import { toSarif } from '../../src/reporter/sarif.js'
import { RULE_REGISTRY } from '../../src/rule-registry.js'
import { playwrightHardcodedTimeout } from '../../src/rules/playwright-hardcoded-timeout.js'
import { computeScore } from '../../src/scoring.js'
import { createBaselineFile, partitionWithBaseline, pruneBaseline, readBaselineFile } from '../../src/utils/baseline.js'
import { loadConfig } from '../../src/utils/config.js'
import { fingerprintFor } from '../../src/utils/fingerprint.js'
import { cliRoot } from './helpers.js'

const bin = path.join(cliRoot, 'dist', 'index.js')
const pkg = JSON.parse(readFileSync(path.join(cliRoot, 'package.json'), 'utf-8')) as {
  version: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  exports?: Record<string, unknown>
  files?: string[]
}

function runCli(args: string[], cwd: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, ANTHROPIC_API_KEY: '' }
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  }).trim()
}

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-v061-cli-'))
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

// ── 1. Fingerprint stability & multiset baseline ────────────────────────────

test('fingerprint stability: ./e2e, ., and ./e2e/a.spec.ts produce identical fingerprints (git root and .testpulse anchor)', async () => {
  const spec = [
    "import { test } from '@playwright/test'",
    "test('empty test', async ({ page }) => {",
    "  await page.goto('/home')",
    '})'
  ].join('\n')

  await withTempProject({ 'e2e/a.spec.ts': spec }, async (dir) => {
    git(dir, 'init', '-b', 'main')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'init')

    const fromDir = await analyzeDirectory(path.join(dir, 'e2e'), { skipIgnores: true })
    const fromRoot = await analyzeDirectory(dir, { skipIgnores: true })
    const fromFile = await analyzeDirectory(path.join(dir, 'e2e', 'a.spec.ts'), { skipIgnores: true })

    const fp = (o: typeof fromDir) => o.results.flatMap(r => r.issues.map(i => i.fingerprint))
    assert.ok(fp(fromRoot).length >= 1)
    assert.deepEqual(fp(fromDir), fp(fromRoot), 'subdir scan must match repo-root scan')
    assert.deepEqual(fp(fromFile), fp(fromRoot), 'single-file scan must match repo-root scan')

    // Also verify with .testpulse/config.json in a non-git dir
    await rm(path.join(dir, '.git'), { recursive: true, force: true })
    await mkdir(path.join(dir, '.testpulse'), { recursive: true })
    await writeFile(path.join(dir, '.testpulse', 'config.json'), JSON.stringify({ rules: {} }))

    const cfgDir = await analyzeDirectory(path.join(dir, 'e2e'), { skipIgnores: true })
    const cfgRoot = await analyzeDirectory(dir, { skipIgnores: true })
    const cfgFile = await analyzeDirectory(path.join(dir, 'e2e', 'a.spec.ts'), { skipIgnores: true })
    assert.deepEqual(fp(cfgDir), fp(cfgRoot))
    assert.deepEqual(fp(cfgFile), fp(cfgRoot))
    assert.deepEqual(fp(cfgRoot), fp(fromRoot))
  })
})

test('duplicate offending lines in the same file get distinct fingerprints (legacy hash preserved for #1) and multiset baseline blocks new duplicates', async () => {
  const dupLine = '  await page.waitForTimeout(100)'
  const src = [
    "import { test, expect } from '@playwright/test'",
    "test('dup waits', async ({ page }) => {",
    dupLine,
    dupLine,
    "  await expect(page.getByText('ok')).toBeVisible()",
    '})'
  ].join('\n')

  await withTempProject({ 'e2e/dup.spec.ts': src }, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const waits = out.results[0].issues.filter(i => i.rule === 'no-hard-wait')
    assert.equal(waits.length, 2)

    const legacyHash = fingerprintFor('no-hard-wait', 'e2e/dup.spec.ts', dupLine)
    assert.equal(waits[0].fingerprint, legacyHash, 'first occurrence keeps exact legacy hash')
    assert.notEqual(waits[1].fingerprint, legacyHash, 'second occurrence must be disambiguated')
    assert.equal(waits[1].fingerprint, fingerprintFor('no-hard-wait', 'e2e/dup.spec.ts', dupLine, 2))

    // Baseline containing only 1 entry with the same fingerprint must NOT hide a 2nd identical fingerprint
    const syntheticBaseline = createBaselineFile(
      [{ file: path.join(dir, 'e2e/dup.spec.ts'), issues: [{ rule: 'no-hard-wait', severity: 'warning', message: 'm', line: 3, fingerprint: 'abc123abc123' }] }],
      dir
    )
    const twoSameFp = [{
      file: path.join(dir, 'e2e/dup.spec.ts'),
      issues: [
        { rule: 'no-hard-wait', severity: 'warning' as const, message: 'm', line: 3, fingerprint: 'abc123abc123' },
        { rule: 'no-hard-wait', severity: 'warning' as const, message: 'm', line: 4, fingerprint: 'abc123abc123' }
      ]
    }]
    const part = partitionWithBaseline(twoSameFp, syntheticBaseline)
    assert.equal(part.existingCount, 1)
    assert.equal(part.newResults[0].issues.length, 1, 'second duplicate must remain as new')
    assert.equal(part.newResults[0].issues[0].line, 4)

    // Multiset prune also preserves multiplicity when baseline JSON lists repeated fingerprints
    const baseFile = path.join(dir, '.testpulse', 'baseline.json')
    await mkdir(path.dirname(baseFile), { recursive: true })
    await writeFile(baseFile, JSON.stringify({
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      count: 2,
      entries: [
        { fingerprint: 'abc123abc123', rule: 'no-hard-wait', file: 'e2e/dup.spec.ts' },
        { fingerprint: 'abc123abc123', rule: 'no-hard-wait', file: 'e2e/dup.spec.ts' }
      ]
    }))
    const loaded = await readBaselineFile(baseFile)
    assert.equal(loaded?.entries.length, 2, 'readBaselineFile must preserve duplicate legacy entries for multiset math')
    const oneLeft = [{
      file: path.join(dir, 'e2e/dup.spec.ts'),
      issues: [{ rule: 'no-hard-wait', severity: 'warning' as const, message: 'm', line: 3, fingerprint: 'abc123abc123' }]
    }]
    const pruned = pruneBaseline(loaded!, oneLeft)
    assert.equal(pruned.prunedCount, 1)
    assert.equal(pruned.updated.count, 1)
  })
})

// ── 2. Single-file CLI, SARIF URI, onlyFiles: [], endpointsOnly, --changed-since ──

test('single-file SARIF emits non-empty uri and --changed-since HEAD does not throw ENOTDIR', async () => {
  const sarif = toSarif(
    [{ file: '/repo/e2e/a.spec.ts', issues: [{ rule: 'no-assertion', severity: 'critical', message: 'msg', line: 1 }] }],
    '/repo/e2e/a.spec.ts'
  )
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'a.spec.ts')

  // Deterministic rule ordering
  const ordered = toSarif(
    [{
      file: '/repo/e2e/a.spec.ts',
      issues: [
        { rule: 'swallowed-error', severity: 'critical', message: 'm1', line: 1 },
        { rule: 'no-assertion', severity: 'critical', message: 'm2', line: 2 }
      ]
    }],
    '/repo'
  )
  assert.deepEqual(ordered.runs[0].tool.driver.rules.map(r => r.id), ['no-assertion', 'swallowed-error'])

  await withTempProject({
    'e2e/a.spec.ts': "import { test } from '@playwright/test'\ntest('empty', async () => {})\n"
  }, async (dir) => {
    git(dir, 'init', '-b', 'main')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'init')

    const sarifRes = runCli(['e2e/a.spec.ts', '--format', 'sarif', '--no-exit'], dir)
    assert.equal(sarifRes.code, 0, sarifRes.err)
    const parsed = JSON.parse(sarifRes.out)
    assert.equal(parsed.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'e2e/a.spec.ts')

    const changedRes = runCli(['e2e/a.spec.ts', '--changed-since', 'HEAD', '--format', 'json', '--no-exit'], dir)
    assert.equal(changedRes.code, 0, changedRes.err)
    assert.ok(!/ENOTDIR/i.test(changedRes.err), changedRes.err)
    const json = JSON.parse(changedRes.out)
    assert.equal(json.files.length, 0)
  })
})

test('analyzeDirectory with onlyFiles: [] returns 0 results instead of scanning the directory', async () => {
  await withTempProject({
    'e2e/a.spec.ts': "import { test } from '@playwright/test'\ntest('empty', async () => {})\n"
  }, async (dir) => {
    const out = await analyzeDirectory(dir, { onlyFiles: [] })
    assert.deepEqual(out.results, [])
    assert.deepEqual(out.endpoints, [])
  })
})

test('analyzeDirectory with endpointsOnly: true skips quality rules while returning endpoints', async () => {
  await withTempProject({
    'tests/orders.spec.ts': `
      import { test, expect } from '@playwright/test'
      test('creates order with hard wait', async ({ page, request }) => {
        await page.waitForTimeout(500)
        const res = await request.post('/orders')
        expect(res.status()).toBe(201)
      })
    `,
    'tests/orders.feature': `
      Feature: Orders
        Scenario: get orders
          Given url 'https://api.example.com'
          And path '/orders'
          When method get
          Then status 200
    `
  }, async (dir) => {
    const out = await analyzeDirectory(dir, { endpointsOnly: true, skipIgnores: true })
    assert.ok(out.endpoints.some(e => e.verb === 'POST' && e.path === '/orders'), 'must collect Playwright endpoints')
    assert.ok(out.endpoints.some(e => e.verb === 'GET' && e.path === '/orders'), 'must collect Karate endpoints')
    assert.deepEqual(out.results.flatMap(r => r.issues), [], 'must skip quality/security/ai-app rules')
  })
})

test('--changed-since filters suppression counts and validates ref before analysis; --output creates parent dirs', async () => {
  await withTempProject({
    'e2e/old.spec.ts': [
      "import { test, expect } from '@playwright/test'",
      "test('old suppressed', async ({ page }) => {",
      '  // testpulse-disable-next-line no-hard-wait -- legacy',
      '  await page.waitForTimeout(100)',
      "  await expect(page.getByText('ok')).toBeVisible()",
      '})'
    ].join('\n'),
    'e2e/new.spec.ts': [
      "import { test } from '@playwright/test'",
      "test('new empty', async () => {})"
    ].join('\n')
  }, async (dir) => {
    git(dir, 'init', '-b', 'main')
    git(dir, 'add', 'e2e/old.spec.ts')
    git(dir, 'commit', '-m', 'base')
    git(dir, 'checkout', '-b', 'feat')
    git(dir, 'add', 'e2e/new.spec.ts')
    git(dir, 'commit', '-m', 'add new')

    const nestedOut = path.join(dir, 'nested', 'reports', 'out.json')
    const res = runCli(['e2e', '--changed-since', 'main', '--format', 'json', '--output', nestedOut, '--no-exit'], dir)
    assert.equal(res.code, 0, res.err)
    assert.ok(existsSync(nestedOut), 'must create missing parent directories for --output')
    const json = JSON.parse(await readFile(nestedOut, 'utf-8'))
    assert.equal(json.files.length, 1)
    assert.equal(json.inlineSuppressed, 0, 'suppression from unchanged old.spec.ts must not leak into diff report')

    // Invalid --changed-since ref fails immediately with exit 2
    const badRef = runCli(['e2e', '--changed-since', 'no-such-ref-xyz'], dir)
    assert.equal(badRef.code, 2)
    assert.match(badRef.err, /--changed-since/)
  })
})

test('readOpenApiAtRef uses git merge-base when HEAD and base ref have diverged', async () => {
  await withTempProject({
    'openapi.yaml': 'openapi: 3.0.3\npaths:\n  /a:\n    get:\n      responses: { "200": {} }\n',
    'tests/a.spec.ts': "import { test } from '@playwright/test'\ntest('a', async ({ request }) => { await request.get('/a') })\n"
  }, async (dir) => {
    git(dir, 'init', '-b', 'main')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'base')
    git(dir, 'checkout', '-b', 'feature')
    // Add /b on feature branch
    await writeFile(
      path.join(dir, 'openapi.yaml'),
      'openapi: 3.0.3\npaths:\n  /a:\n    get:\n      responses: { "200": {} }\n  /b:\n    get:\n      responses: { "200": {} }\n'
    )
    git(dir, 'add', 'openapi.yaml')
    git(dir, 'commit', '-m', 'add /b on feature')

    // Advance main by changing /a's security (diverged after branch point)
    git(dir, 'checkout', 'main')
    await writeFile(
      path.join(dir, 'openapi.yaml'),
      'openapi: 3.0.3\nsecurity: [{ bearerAuth: [] }]\npaths:\n  /a:\n    get:\n      responses: { "200": {} }\n'
    )
    git(dir, 'add', 'openapi.yaml')
    git(dir, 'commit', '-m', 'secure /a on main')

    git(dir, 'checkout', 'feature')
    const res = runCli(['security-coverage', 'tests', '--openapi', 'openapi.yaml', '--openapi-base', 'main', '--format', 'json'], dir)
    assert.equal(res.code, 0, res.err)
    const report = JSON.parse(res.out)
    // merge-base has unsecured /a, feature has unsecured /a + /b -> only /b is changed (NOT /a!)
    assert.deepEqual(report.rows.map((r: { path: string }) => r.path), ['/b'])
  })
})

// ── 3. Config validation ────────────────────────────────────────────────────

test('loadConfig rejects malformed JSON, invalid severity, and non-array ignoreFiles; records configWarnings for unknown rule IDs', async () => {
  await withTempProject({
    '.testpulse/config.json': '{ not valid json'
  }, async (dir) => {
    await assert.rejects(() => loadConfig(dir), /config\.json/i)
  })

  await withTempProject({
    '.testpulse/ignores.json': '{ bad json'
  }, async (dir) => {
    await assert.rejects(() => loadConfig(dir), /ignores\.json/i)
  })

  await withTempProject({
    '.testpulse/config.json': JSON.stringify({ rules: { 'no-assertion': { severity: 'error' } } })
  }, async (dir) => {
    await assert.rejects(() => loadConfig(dir), /severity/i)
  })

  await withTempProject({
    '.testpulse/config.json': JSON.stringify({ ignoreFiles: '**/generated/**' })
  }, async (dir) => {
    await assert.rejects(() => loadConfig(dir), /ignoreFiles/i)
  })

  await withTempProject({
    '.testpulse/config.json': JSON.stringify({ rules: { 'no-such-rule-xyz': 'off' } })
  }, async (dir) => {
    const resolved = await loadConfig(dir)
    assert.ok(resolved.configWarnings?.some(w => w.includes('no-such-rule-xyz')), `expected warning, got ${JSON.stringify(resolved.configWarnings)}`)
  })
})

// ── 4. Registry parity, threshold & category backfill ──────────────────────

test('RULE_REGISTRY parity: security-hygiene/ai-app include cypress, vitest, jest, selenium; cucumber metadata; thresholds', async () => {
  for (const [id, meta] of Object.entries(RULE_REGISTRY)) {
    if ((meta.category === 'security-hygiene' || meta.category === 'ai-app') && !id.startsWith('karate-')) {
      for (const fw of ['cypress', 'vitest', 'jest', 'selenium'] as const) {
        assert.ok(meta.frameworks.includes(fw), `${id} must include framework ${fw}`)
      }
    }
  }

  assert.match(RULE_REGISTRY['karate-excessive-retry-window'].description, />\s*60s/)
  assert.ok(RULE_REGISTRY['no-hard-wait'].frameworks.includes('cucumber'))
  assert.ok(RULE_REGISTRY['no-css-selector'].frameworks.includes('cucumber'))

  // playwright-hardcoded-timeout uses > 30_000 (strictly greater)
  const astExact = parse('test.setTimeout(30000)', { loc: true, range: true })
  const exprExact = (astExact.body[0] as { expression: unknown }).expression as Parameters<typeof playwrightHardcodedTimeout>[0]
  assert.equal(playwrightHardcodedTimeout(exprExact).length, 0, '30000ms must not trigger >30s rule')

  const astOver = parse('test.setTimeout(30001)', { loc: true, range: true })
  const exprOver = (astOver.body[0] as { expression: unknown }).expression as Parameters<typeof playwrightHardcodedTimeout>[0]
  assert.equal(playwrightHardcodedTimeout(exprOver).length, 1, '30001ms must trigger >30s rule')

  // Category backfill on emitted issues (e.g. rule without explicit category property)
  await withTempProject({
    'e2e/cat.spec.ts': "import { test } from '@playwright/test'\ntest('t', async ({ page }) => { await page.waitForTimeout(500); page.click('#x') })\n"
  }, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    assert.ok(out.results[0].issues.length > 0)
    for (const issue of out.results[0].issues) {
      assert.equal(issue.category, RULE_REGISTRY[issue.rule]?.category, `missing category for ${issue.rule}`)
    }
  })
})

// ── 5. Scoring sanity ───────────────────────────────────────────────────────

test('scoring: 30 info findings do not yield score 0 with Grade A; 0 files / 100% parseError do not report 100% clean files', () => {
  const infoHeavy = computeScore({ files: 5, cleanFiles: 0, tests: 10, critical: 0, warning: 0, info: 30 })
  assert.ok(infoHeavy.score >= 80, `30 info findings should not collapse score to ${infoHeavy.score} with grade ${infoHeavy.grade}`)
  assert.equal(infoHeavy.grade, 'A')

  const zeroFiles = computeScore({ files: 0, cleanFiles: 0, tests: 0, critical: 0, warning: 0, info: 0 })
  assert.equal(zeroFiles.cleanFilesPercent, 0)

  const allFailed = computeScore({ files: 3, cleanFiles: 0, tests: 0, critical: 0, warning: 0, info: 0 })
  assert.equal(allFailed.cleanFilesPercent, 0)
})

// ── 6. Markdown escaping ────────────────────────────────────────────────────

test('markdown escapes [ and ] so ![x](https://evil.example) cannot render as an image or link', () => {
  const payload = '![x](https://evil.example)'
  const escaped = escapeMdCell(payload)
  assert.ok(!escaped.includes('![x]('), escaped)
  assert.ok(escaped.includes('\\[x\\]'), escaped)

  const score = computeScore({ files: 1, cleanFiles: 0, tests: 1, critical: 0, warning: 1, info: 0 })
  const md = toMarkdown(
    [{
      file: '/repo/e2e/a.spec.ts',
      tests: 1,
      issues: [{ rule: 'no-hard-wait', severity: 'warning', message: payload, line: 1 }],
      parseError: payload
    }],
    '/repo',
    score.score,
    score
  )
  assert.ok(!md.includes('![x](https://evil.example)'), md)
  assert.ok(!md.includes('[x](https://evil.example)'), md)
})

// ── 7. init.ts detection, persist-credentials & dynamic version ────────────

test('init detects Cypress, Vitest, REST Assured, emits persist-credentials: false, and uses package.json version', async () => {
  await withTempProject({
    'cypress/e2e/login.cy.ts': "describe('login', () => { it('works', () => { cy.visit('/') }) })",
    'tests/orders.api.test.ts': "import { it } from 'vitest'\nimport request from 'supertest'\nit('ok', async () => { await request(app).get('/x').expect(200) })",
    'src/test/java/ApiTest.java': "import io.restassured.RestAssured;\nclass ApiTest {}"
  }, async (dir) => {
    const detected = await detectProjectLayout(dir)
    assert.ok(detected.frameworks.includes('cypress'), `frameworks: ${detected.frameworks}`)
    assert.ok(detected.frameworks.includes('vitest'), `frameworks: ${detected.frameworks}`)
    assert.ok(detected.frameworks.includes('rest-assured'), `frameworks: ${detected.frameworks}`)
  })

  const yaml = renderWorkflowYaml('tests', 'openapi.yaml')
  assert.ok(yaml.includes('persist-credentials: false'), yaml)
  assert.ok(yaml.includes(`testpulse-dev/testpulse@v${pkg.version}`), yaml)
})

// ── 8. Packaging manifest contract ─────────────────────────────────────────

test('packages/cli/package.json ships typescript in dependencies, mammoth in optionalDependencies, and exact transitive .d.ts exports', () => {
  assert.ok(pkg.dependencies?.typescript, 'typescript must be in dependencies')
  assert.equal(pkg.devDependencies?.typescript, undefined, 'typescript should not stay duplicated in devDependencies')
  assert.ok(pkg.optionalDependencies?.mammoth, 'mammoth must be in optionalDependencies')
  assert.equal(pkg.dependencies?.mammoth, undefined, 'mammoth should move out of dependencies')

  const expectedTypes = [
    'dist/analyzer.d.ts',
    'dist/codebase.d.ts',
    'dist/junit.d.ts',
    'dist/scoring.d.ts',
    'dist/types.d.ts',
    'dist/utils/config.d.ts',
    'dist/utils/glob.d.ts',
    'dist/utils/redact.d.ts'
  ]
  for (const key of ['.', './analyzer', './codebase', './junit', './scoring', './utils/redact']) {
    const entry = pkg.exports?.[key] as { types?: string; default?: string } | undefined
    assert.equal(typeof entry, 'object', `exports[${key}] must declare { types, default }`)
    assert.equal(typeof entry?.default, 'string', `exports[${key}].default must be a string`)
    assert.equal(typeof entry?.types, 'string', `exports[${key}].types must be a string`)
    assert.ok(pkg.files?.includes(entry.types.replace(/^\.\//, '')), `files must allowlist ${entry.types}`)
  }
  assert.ok(pkg.files?.includes('!dist/**/*.d.ts'), 'files must keep excluding !dist/**/*.d.ts before the allowlist')
  assert.ok(pkg.files?.includes('!dist/**/*.d.ts.map'), 'files must keep excluding !dist/**/*.d.ts.map')
  assert.ok(pkg.files?.includes('!dist/**/*.map'), 'files must keep excluding !dist/**/*.map')
  for (const dts of expectedTypes) {
    assert.ok(pkg.files?.includes(dts), `files must allowlist transitive declaration ${dts}`)
  }
})

// ── 9. Review Round 1 regressions ──────────────────────────────────────────

test('partial scans (single-file and subdir) never report false stale ignores or baseline resolvedCount', async () => {
  const specA = "import { test } from '@playwright/test'\ntest('empty a', async () => {})\n"
  const specB = "import { test } from '@playwright/test'\ntest('empty b', async () => {})\n"
  const fpB = fingerprintFor('no-assertion', 'other/b.spec.ts', "test('empty b', async () => {})")

  await withTempProject({
    'e2e/a.spec.ts': specA,
    'other/b.spec.ts': specB,
    '.testpulse/ignores.json': JSON.stringify({
      version: 1,
      ignores: [{ fingerprint: fpB, rule: 'no-assertion', file: 'other/b.spec.ts', reason: 'legacy' }]
    }),
    '.testpulse/baseline.json': JSON.stringify({
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      count: 1,
      entries: [{ fingerprint: fpB, rule: 'no-assertion', file: 'other/b.spec.ts' }]
    })
  }, async (dir) => {
    // Subdirectory scan via analyzer API
    const subOut = await analyzeDirectory(path.join(dir, 'e2e'))
    assert.deepEqual(subOut.staleIgnoreFingerprints, [], 'subdir scan must not flag repo-root ignores as stale')

    // Single-file scan via analyzer API
    const fileOut = await analyzeDirectory(path.join(dir, 'e2e', 'a.spec.ts'))
    assert.deepEqual(fileOut.staleIgnoreFingerprints, [], 'single-file scan must not flag repo-root ignores as stale')

    // Subdirectory scan via CLI --format json
    const subCli = runCli(['e2e', '--format', 'json', '--no-exit'], dir)
    assert.equal(subCli.code, 0, subCli.err)
    const subJson = JSON.parse(subCli.out)
    assert.equal(subJson.baseline?.resolved, 0, 'subdir CLI scan must not report repo-root baseline entries as resolved')

    // Single-file scan via CLI --format json
    const fileCli = runCli(['e2e/a.spec.ts', '--format', 'json', '--no-exit'], dir)
    assert.equal(fileCli.code, 0, fileCli.err)
    const fileJson = JSON.parse(fileCli.out)
    assert.equal(fileJson.baseline?.resolved, 0, 'single-file CLI scan must not report repo-root baseline entries as resolved')

    // Full repo-root scan still detects stale ignore when target was removed
    await rm(path.join(dir, 'other', 'b.spec.ts'))
    const fullOut = await analyzeDirectory(dir)
    assert.deepEqual(fullOut.staleIgnoreFingerprints, [fpB], 'full root scan must still report genuinely stale ignores')
  })
})

test('init --baseline in git subproject and baseline /other/dir from unrelated cwd anchor fingerprints consistently', async () => {
  await withTempProject({
    'app/e2e/a.spec.ts': "import { test } from '@playwright/test'\ntest('empty sub', async () => {})\n"
  }, async (repoDir) => {
    git(repoDir, 'init', '-b', 'main')
    git(repoDir, 'add', '.')
    git(repoDir, 'commit', '-m', 'init')

    const appDir = path.join(repoDir, 'app')
    const initRes = runCli(['init', '--baseline'], appDir)
    assert.equal(initRes.code, 0, initRes.err)
    const baseJson = JSON.parse(await readFile(path.join(appDir, '.testpulse', 'baseline.json'), 'utf-8')) as {
      entries: Array<{ file: string; fingerprint: string }>
    }
    assert.equal(baseJson.entries.length, 1)
    assert.equal(baseJson.entries[0].file, 'e2e/a.spec.ts', 'init --baseline must anchor file metadata to configDir parent, not git root above it')
    assert.equal(
      baseJson.entries[0].fingerprint,
      fingerprintFor('no-assertion', 'e2e/a.spec.ts', "test('empty sub', async () => {})")
    )
  })

  await withTempProject({
    'target/a.spec.ts': "import { test } from '@playwright/test'\ntest('empty target', async () => {})\n"
  }, async (targetParent) => {
    await withTempProject({}, async (unrelatedCwd) => {
      const targetDir = path.join(targetParent, 'target')
      const baseRes = runCli(['baseline', targetDir], unrelatedCwd)
      assert.equal(baseRes.code, 0, baseRes.err)
      const baselinePath = path.join(unrelatedCwd, '.testpulse', 'baseline.json')
      const checkRes = runCli([targetDir, '--baseline', baselinePath, '--format', 'json', '--no-exit'], unrelatedCwd)
      assert.equal(checkRes.code, 0, checkRes.err)
      const json = JSON.parse(checkRes.out)
      assert.equal(json.baseline?.existing, 1, 'baseline created from unrelated cwd must match subsequent scan of /other/dir')
      assert.equal(json.files[0].issues.length, 0)
    })
  })
})

test('scoring: 100% parseError returns 0/F and grade derives from rounded findingsPer100Tests', () => {
  const allUnparseable = computeScore({ files: 3, cleanFiles: 0, tests: 0, critical: 0, warning: 0, info: 0 })
  assert.equal(allUnparseable.score, 0)
  assert.equal(allUnparseable.grade, 'F')
  assert.equal(allUnparseable.cleanFilesPercent, 0)

  // 54 warnings / 1000 tests = 5.4 -> rounded findingsPer100Tests === 5 -> must be Grade A (not B)
  const roundedEdge = computeScore({ files: 10, cleanFiles: 0, tests: 1000, critical: 0, warning: 54, info: 0 })
  assert.equal(roundedEdge.findingsPer100Tests, 5)
  assert.equal(roundedEdge.grade, 'A')
})

test('bonus fixes: --scaffold invalid framework error, Object.hasOwn in config, and rootBoundary skips git root lookup', async () => {
  await withTempProject({
    'openapi.yaml': 'openapi: 3.0.3\npaths:\n  /health:\n    get:\n      responses: { "200": {} }\n',
    'tests/a.spec.ts': "import { test } from '@playwright/test'\ntest('a', async ({ request }) => { await request.get('/health') })\n"
  }, async (dir) => {
    const badScaffold = runCli(['security-coverage', 'tests', '--openapi', 'openapi.yaml', '--scaffold', 'bogus'], dir)
    assert.equal(badScaffold.code, 2)
    assert.match(badScaffold.err, /--scaffold must be playwright or karate/i)
  })

  // Prototype property names like "toString" / "constructor" must warn as unknown rules (Object.hasOwn)
  await withTempProject({
    '.testpulse/config.json': JSON.stringify({ rules: { toString: 'off', constructor: 'off' } })
  }, async (dir) => {
    const resolved = await loadConfig(dir)
    assert.ok(resolved.configWarnings.some(w => w.includes('toString')), `expected toString warning: ${resolved.configWarnings}`)
    assert.ok(resolved.configWarnings.some(w => w.includes('constructor')), `expected constructor warning: ${resolved.configWarnings}`)
  })

  // rootBoundary anchors fingerprints to rootBoundary even inside an enclosing git repo
  await withTempProject({
    'sub/tests/a.spec.ts': "import { test } from '@playwright/test'\ntest('empty bounded', async () => {})\n"
  }, async (outerGitDir) => {
    git(outerGitDir, 'init', '-b', 'main')
    git(outerGitDir, 'add', '.')
    git(outerGitDir, 'commit', '-m', 'init')

    const sub = path.join(outerGitDir, 'sub')
    const bounded = await analyzeDirectory(path.join(sub, 'tests'), { rootBoundary: sub, skipIgnores: true })
    assert.equal(
      bounded.results[0].issues[0].fingerprint,
      fingerprintFor('no-assertion', 'tests/a.spec.ts', "test('empty bounded', async () => {})")
    )
  })
})

test('NEW P1-A: default boundaryDir anchors to repo root so subdir and single-file scans resolve sibling Page Objects while explicit rootBoundary blocks escape', async () => {
  const loginPage = [
    "import { expect, type Page } from '@playwright/test'",
    'export class LoginPage {',
    '  constructor(private readonly page: Page) {}',
    '  async openDashboard() {',
    "    await expect(this.page.getByText('Home')).toBeVisible()",
    '  }',
    '}'
  ].join('\n')
  const spec = [
    "import { test } from '@playwright/test'",
    "import { LoginPage } from '../pages/LoginPage'",
    "test('logs in', async ({ page }) => {",
    '  const loginPage = new LoginPage(page)',
    '  await loginPage.openDashboard()',
    '})'
  ].join('\n')

  await withTempProject({
    'pages/LoginPage.ts': loginPage,
    'tests/login.spec.ts': spec
  }, async (repoDir) => {
    git(repoDir, 'init', '-b', 'main')
    git(repoDir, 'add', '.')
    git(repoDir, 'commit', '-m', 'init')

    const subdirOut = await analyzeDirectory(path.join(repoDir, 'tests'), { skipIgnores: true })
    const subdirNoAssert = subdirOut.results.flatMap(r => r.issues.filter(i => i.rule === 'no-assertion'))
    assert.equal(subdirNoAssert.length, 0, 'subdir scan must resolve ../pages/LoginPage inside repo root')

    const fileOut = await analyzeDirectory(path.join(repoDir, 'tests', 'login.spec.ts'), { skipIgnores: true })
    const fileNoAssert = fileOut.results.flatMap(r => r.issues.filter(i => i.rule === 'no-assertion'))
    assert.equal(fileNoAssert.length, 0, 'single-file scan must resolve ../pages/LoginPage inside repo root')

    const confinedOut = await analyzeDirectory(path.join(repoDir, 'tests'), {
      skipIgnores: true,
      rootBoundary: path.join(repoDir, 'tests')
    })
    const confinedNoAssert = confinedOut.results.flatMap(r => r.issues.filter(i => i.rule === 'no-assertion'))
    assert.equal(confinedNoAssert.length, 1, 'explicit rootBoundary must keep blocking ../pages/LoginPage')
  })
})

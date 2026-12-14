import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { redactSecrets } from '../../src/utils/redact.js'
import { scanSecurityHygiene } from '../../src/rules/security-hygiene.js'
import { parseOpenApiFile } from '../../src/openapi.js'
import { parsePlaywright } from '../../src/parsers/playwright.js'
import { extractPlaywrightEndpoints } from '../../src/parsers/playwright-api.js'
import { extractTestCases } from '../../src/parsers/playwright-model.js'
import { parse } from '@typescript-eslint/typescript-estree'
import { parseFeature } from '../../src/parsers/karate.js'
import { buildKarateContext } from '../../src/parsers/karate-project.js'
import { analyzeDirectory } from '../../src/analyzer.js'
import { compileGlob, globSearchRoot } from '../../src/utils/glob.js'
import { parseJunitFile, findJunitFiles } from '../../src/junit.js'
import { findDocFiles } from '../../src/docs.js'
import { toSarif } from '../../src/reporter/sarif.js'
import { assertSafeUploadUrl } from '../../src/pusher.js'
import { analyseTools, listToolsHttp } from '../../src/mcp/audit.js'
import { RULE_REGISTRY } from '../../src/rule-registry.js'

test('redact: tokens ending in hyphen and new providers are detected and redacted', () => {
  const googleEndingHyphen = 'AIza' + 'A'.repeat(34) + '-'
  const slackEndingHyphen = 'xoxb-1234567890-abcdef-'
  const anthropicEndingHyphen = 'sk-ant-' + 'a1b2c3d4e5f6g7h8i9j0-'
  const jwtEndingHyphen = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij-'
  const openaiProj = 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2'
  const openaiSvc = 'sk-svcacct-' + 'A1b2C3d4E5f6G7h8I9j0K1l2'
  const gitlab = 'glpat-' + 'A1b2C3d4E5f6G7h8I9j0-'
  const npmTok = 'npm_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'
  const hfTok = 'hf_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'

  for (const tok of [
    googleEndingHyphen, slackEndingHyphen, anthropicEndingHyphen, jwtEndingHyphen,
    openaiProj, openaiSvc, gitlab, npmTok, hfTok
  ]) {
    const sample = `const k = '${tok}'`
    const redacted = redactSecrets(sample)
    assert.ok(!redacted.includes(tok), `failed to redact ${tok} -> ${redacted}`)
    const issues = scanSecurityHygiene(sample).filter(i => i.rule === 'hardcoded-secret')
    assert.equal(issues.length, 1, `hardcoded-secret missed ${tok}`)
  }
})

test('redact: case-insensitive auth schemes, escaped quotes, and $/\# env values', () => {
  assert.ok(!redactSecrets('authorization: bearer Zq8vTr2LmP9xKd4w').includes('Zq8vTr2LmP9xKd4w'))
  assert.ok(!redactSecrets('authorization: TOKEN Zq8vTr2LmP9xKd4w').includes('Zq8vTr2LmP9xKd4w'))

  const escaped = `const password = "abc\\"defZq8vTr2"`
  const outEscaped = redactSecrets(escaped)
  assert.ok(!outEscaped.includes('defZq8vTr2'), outEscaped)

  assert.ok(!redactSecrets('DB_PASSWORD=$uperSecret123').includes('uperSecret123'))
  assert.ok(!redactSecrets('DB_PASSWORD=#secretValue99').includes('secretValue99'))
  // Interpolations still preserved
  assert.equal(redactSecrets('DB_PASSWORD=${DB_PASSWORD}'), 'DB_PASSWORD=${DB_PASSWORD}')
  assert.equal(redactSecrets('DB_PASSWORD=#(password)'), 'DB_PASSWORD=#(password)')
})

test('OpenAPI: blocks prototype traversal in $ref, handles empty/scalar YAML, trailing slashes, optional auth', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-openapi-'))
  try {
    const emptyFile = path.join(dir, 'empty.yaml')
    await writeFile(emptyFile, '')
    assert.deepEqual(await parseOpenApiFile(emptyFile), [])

    const scalarFile = path.join(dir, 'scalar.yaml')
    await writeFile(scalarFile, 'just a string\n')
    assert.deepEqual(await parseOpenApiFile(scalarFile), [])

    const specFile = path.join(dir, 'spec.yaml')
    await writeFile(specFile, `
openapi: 3.0.3
security:
  - bearerAuth: []
paths:
  /null-path: null
  /items/:
    get:
      security:
        - {}
        - bearerAuth: []
      parameters:
        - $ref: '#/constructor/prototype'
        - $ref: '#/__proto__/toString'
      responses:
        '200': {}
  /orders/:
    post:
      responses:
        '201': {}
`)
    const targets = await parseOpenApiFile(specFile)
    const getItems = targets.find(t => t.verb === 'GET' && t.path === '/items')
    assert.ok(getItems, 'trailing slash should be stripped from /items/')
    assert.equal(getItems!.secured, false, 'security: [{}, { bearerAuth: [] }] makes auth optional')
    const postOrders = targets.find(t => t.verb === 'POST' && t.path === '/orders')
    assert.ok(postOrders)
    assert.equal(postOrders!.secured, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Playwright 3-arg test(title, details, fn) is handled across model, api, no-assertion, conditional', () => {
  const src = `import { test, expect } from '@playwright/test'
test('empty tagged test', { tag: '@smoke' }, async ({ page }) => {
  await page.goto('/')
})
test('conditional tagged test', { annotation: { type: 'issue' } }, async ({ page }) => {
  if (Math.random() > 0.5) {
    await page.click('#a')
  }
  await expect(page).toHaveTitle('Hi')
})
test('api tagged test', { tag: '@api' }, async ({ request }) => {
  const res = await request.get('/orders/42')
  expect(res.status()).toBe(401)
})`
  const issues = parsePlaywright(src, 'tagged.spec.ts')
  assert.ok(issues.some(i => i.rule === 'no-assertion' && i.message.includes('empty tagged test')))
  assert.ok(issues.some(i => i.rule === 'playwright-conditional-in-test'))
  const endpoints = extractPlaywrightEndpoints(src, 'tagged.spec.ts')
  assert.equal(endpoints.length, 1)
  assert.equal(endpoints[0].path, '/orders/42')
  assert.equal(endpoints[0].status, 401)
})

test('tautological-assertion and playwright-model respect .not negation', () => {
  const src = `import { test, expect } from '@playwright/test'
test('negations', async ({ request }) => {
  const res = await request.get('/items')
  expect(res.status()).not.toBe(200)
  expect(res.status()).not.toBe(401)
  expect(res).not.toBe(res)
  expect(true).not.toBe(false)
  expect(1).not.toBeNull()
})`
  const issues = parsePlaywright(src, 'neg.spec.ts')
  const taut = issues.filter(i => i.rule === 'tautological-assertion')
  assert.equal(taut.length, 2, `expected 2 negated tautologies, got: ${taut.map(t => t.message).join('; ')}`)
  assert.ok(taut.every(t => !t.message.includes('expect(res)')))

  const ast = parse(src, { loc: true, range: true })
  const [tc] = extractTestCases(ast, src)
  assert.equal(tc.hasSuccessStatusAssertion, false)
  assert.equal(tc.hasErrorStatusAssertion, false)
})

test('commented-out-assertion matches // await expect(...) and copy-paste-variant avoids test.each', () => {
  const src = `import { test, expect } from '@playwright/test'
test('buy item 1', async ({ page }) => {
  // await expect(page.getByText('ok')).toBeVisible()
  await expect(page.getByText('1')).toBeVisible()
})
test('buy item 2', async ({ page }) => {
  await expect(page.getByText('2')).toBeVisible()
})`
  const issues = parsePlaywright(src, 'cp.spec.ts')
  assert.ok(issues.some(i => i.rule === 'commented-out-assertion'))
  const cp = issues.find(i => i.rule === 'copy-paste-variant')
  assert.ok(cp)
  assert.ok(!cp.message.includes('test.each') && !(cp.suggestion ?? '').includes('test.each'))
  assert.ok(cp.message.includes('for (const'))
})

test('Karate: docstring handling with comments and single-line triple quotes + feature-level @ignore', async () => {
  const feat = parseFeature(`Feature: docs
  # """ this comment must not toggle docstring mode
  Scenario: after comment
    Given url 'http://localhost'
    * def text = """inline docstring"""
    When method get
    Then status 200
`)
  assert.equal(feat.scenarios.length, 1)
  assert.equal(feat.scenarios[0].steps.length, 4)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-karate-ign-'))
  try {
    const f = path.join(dir, 'ignored.feature')
    await writeFile(f, `@ignore\nFeature: helper\n  Scenario: create\n    Given url 'http://localhost'\n    And path '/orders'\n    When method post\n    Then status 201\n`)
    const ctx = await buildKarateContext([f])
    assert.deepEqual(ctx.collectAllEndpoints(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Cucumber Java: rules registered and Thread.sleep is not double-reported with selenium-java', async () => {
  assert.ok(RULE_REGISTRY['cucumber-java-empty-step-body'])
  assert.ok(RULE_REGISTRY['cucumber-java-explicit-sleep'])
  assert.ok(RULE_REGISTRY['cucumber-java-print-in-step'])

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-cuke-java-'))
  try {
    await writeFile(path.join(dir, 'Steps.java'), `
import io.cucumber.java.en.When;
import org.openqa.selenium.WebDriver;
public class Steps {
  @When("I wait")
  public void waitStep() throws Exception {
    Thread.sleep(500);
    // Thread.sleep(999);
  }
}
`)
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const sleepIssues = out.results[0].issues.filter(i => i.rule.includes('sleep'))
    assert.equal(sleepIssues.length, 1, `expected single sleep issue, got ${sleepIssues.map(i => i.rule).join(', ')}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('glob: handles ** nested/zero-dir, Windows backslashes, and stays linear on adversarial input', async () => {
  const m = compileGlob('docs/**/*.md')
  assert.equal(m('docs/readme.md'), true)
  assert.equal(m('docs/a/b/guide.md'), true)
  assert.equal(m('docs\\a\\b\\guide.md'), true)
  assert.equal(m('other/readme.md'), false)
  assert.equal(globSearchRoot('C:\\repo\\docs\\**\\*.md'), 'C:/repo/docs')

  const start = Date.now()
  const evil = compileGlob('**/*/*/*/*/*/*/*/*a')
  assert.equal(evil('b'.repeat(500)), false)
  assert.ok(Date.now() - start < 500)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-docs-glob-'))
  try {
    await mkdir(path.join(dir, 'nested', 'deep'), { recursive: true })
    await writeFile(path.join(dir, 'top.md'), '# Top')
    await writeFile(path.join(dir, 'nested', 'deep', 'sub.md'), '# Sub')
    const found = await findDocFiles(dir, '**/*.md')
    assert.equal(found.length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('JUnit: keeps direct testcases alongside nested testsuites and skips symlink loops', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-junit-'))
  try {
    const xmlPath = path.join(dir, 'report.xml')
    await writeFile(xmlPath, `
<testsuite name="outer">
  <testcase name="direct-case" time="0.1" />
  <testsuite name="inner">
    <testcase name="nested-case" time="0.2" />
  </testsuite>
</testsuite>`)
    const results = await parseJunitFile(xmlPath)
    assert.deepEqual(results.map(r => r.name).sort(), ['direct-case', 'nested-case'])

    // Symlink loop does not hang findJunitFiles
    try {
      await symlink(dir, path.join(dir, 'loop'))
    } catch { /* Windows without symlink privilege */ }
    const files = await findJunitFiles(dir, '**/*.xml')
    assert.equal(files.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SARIF: uses package.json version and percent-encodes URI segments', () => {
  const sarif = toSarif([{
    file: '/repo/e2e/my test #1.spec.ts',
    issues: [{ rule: 'no-assertion', severity: 'critical', message: 'msg', line: 5 }]
  }], '/repo')
  assert.notEqual(sarif.runs[0].tool.driver.version, '0.2.0')
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'e2e/my%20test%20%231.spec.ts')
})

test('pusher: blocks plain http:// with token on external hosts, allows loopback and https://', () => {
  assert.throws(() => assertSafeUploadUrl('http://api.example.com/api/runs', true), /unencrypted http/i)
  assert.doesNotThrow(() => assertSafeUploadUrl('https://api.example.com/api/runs', true))
  assert.doesNotThrow(() => assertSafeUploadUrl('http://localhost:3000/api/runs', true))
  assert.doesNotThrow(() => assertSafeUploadUrl('http://127.0.0.1:3000/api/runs', true))
  assert.doesNotThrow(() => assertSafeUploadUrl('http://[::1]:3000/api/runs', true))
  assert.throws(() => assertSafeUploadUrl('file:///etc/passwd', false), /protocol/i)
})

test('MCP audit: validates HTTP(S) protocol and handles malformed tool shapes defensively', async () => {
  await assert.rejects(() => listToolsHttp('file:///etc/passwd'), /protocol/i)
  const malformed = [null, {}, { name: 123 }, { name: 'ok_tool', description: null, inputSchema: { properties: { x: null } } }] as any
  assert.deepEqual(analyseTools(malformed), [])
})

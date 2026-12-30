import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { analyzeDirectory } from '../../src/analyzer.js'
import { parseCucumberJava } from '../../src/parsers/cucumber-java.js'
import { parseCucumberSteps } from '../../src/parsers/cucumber-steps.js'
import { parseKarate } from '../../src/parsers/karate.js'
import { parsePlaywright } from '../../src/parsers/playwright.js'
import { parseSeleniumJava } from '../../src/parsers/selenium-java.js'
import { RULE_REGISTRY } from '../../src/rule-registry.js'
import { LLM_SIGNAL, scanAiApp } from '../../src/rules/ai-app.js'
import {
  isBasicAuthCredential,
  isPlaceholderCredential,
  scanSecurityHygiene
} from '../../src/rules/security-hygiene.js'
import type { IssueSeverity } from '../../src/types.js'

async function withTempFiles(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-v061-rules-'))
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

// ── 1. P0 #5 — missing-await FPs on arr.fill(0) & non-Playwright this.* ─────

test('P0 #5 missing-await: arr.fill(0), buf.fill(0), and non-Playwright this.* produce 0 findings; Playwright page/this.page/this.locator fill & click fire critical', () => {
  const safeSrc = `import { test, expect } from '@playwright/test'
class Counter {
  click() {}
  fill(_v: number) {}
  run() {
    this.click()
    this.fill(0)
  }
}
test('synchronous array, buffer, and helper calls are not async Playwright', async () => {
  const arr = new Array(4)
  arr.fill(0)
  const buf = Buffer.alloc(8)
  buf.fill(0)
  new Counter().run()
  expect(arr[0]).toBe(0)
})`
  assert.deepEqual(
    parsePlaywright(safeSrc, 'safe.spec.ts').filter(i => i.rule === 'missing-await'),
    []
  )

  const badSrc = `import { test } from '@playwright/test'
class LoginPage {
  constructor(private readonly page: any) {}
  async submit() {
    this.page.fill('#email', 'qa@example.com')
    this.page.click('#submit')
    this.locator('#code').fill('1234')
  }
}
test('real missing await on Playwright fill', async ({ page }) => {
  page.fill('#a', 'b')
  await new LoginPage(page).submit()
})`
  const hits = parsePlaywright(badSrc, 'bad.spec.ts').filter(i => i.rule === 'missing-await')
  assert.deepEqual(hits.map(h => h.line), [5, 6, 7, 11])
  assert.ok(hits.every(h => h.severity === 'critical'))
})

// ── 2. P0 #6 — karate-hardcoded-auth-token & isPlaceholderCredential ────────

test('P0 #6 karate-hardcoded-auth-token: placeholder API keys and placeholder Basic auth produce 0 issues; real tokens fire critical', async () => {
  assert.equal(isPlaceholderCredential('dummy-test-api-key-placeholder-12345'), true)
  assert.equal(isPlaceholderCredential('Basic dGVzdDp0ZXN0LXBhc3N3b3Jk'), true) // test:test-password
  assert.equal(isPlaceholderCredential(`Basic ${Buffer.from('user:pass').toString('base64')}`), true)
  assert.equal(isPlaceholderCredential(`Basic ${Buffer.from('demo:demo').toString('base64')}`), true)

  const realSecret = 'Zq8vTr2LmP9xKd4w'
  const realBasic = `Basic ${Buffer.from(`svc-user:${realSecret}`).toString('base64')}`
  const realJwt = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbi11c2VyIn0.${realSecret}`
  assert.equal(isPlaceholderCredential(realBasic), false)
  assert.equal(isPlaceholderCredential(realJwt), false)
  assert.equal(isPlaceholderCredential(`${realSecret}${realSecret}`), false)

  const placeholderFeature = [
    'Feature: Auth placeholders',
    'Scenario: Uses dummy credentials in negative test',
    "  Given url 'https://staging.example.com/v1/items'",
    "  * header x-api-key = 'dummy-test-api-key-placeholder-12345'",
    "  * header Authorization = 'Basic dGVzdDp0ZXN0LXBhc3N3b3Jk'",
    '  When method get',
    '  Then status 401'
  ].join('\n')

  assert.deepEqual(
    parseKarate(placeholderFeature, 'auth.feature').filter(i => i.rule === 'karate-hardcoded-auth-token'),
    []
  )

  await withTempFiles({ 'auth.feature': placeholderFeature }, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const authIssues = out.results.flatMap(r => r.issues).filter(
      i => i.rule === 'karate-hardcoded-auth-token' || i.rule === 'hardcoded-secret'
    )
    assert.deepEqual(authIssues, [])
  })

  const realFeature = [
    'Feature: Auth leaks',
    'Scenario: Hardcoded real credentials',
    "  Given url 'https://staging.example.com/v1/items'",
    `  * header Authorization = 'Bearer ${realJwt}'`,
    `  * header Authorization = '${realBasic}'`,
    `  * header x-api-key = '${realSecret}${realSecret}'`,
    '  When method get',
    '  Then status 200',
    '  And match response.ok == true'
  ].join('\n')

  const badHits = parseKarate(realFeature, 'leaks.feature').filter(i => i.rule === 'karate-hardcoded-auth-token')
  assert.equal(badHits.length, 3)
  assert.ok(badHits.every(h => h.severity === 'critical'))
})

// ── 3. P0 #7 — security-hygiene.ts & ai-app.ts FP fixes ────────────────────

test('P0 #7 security-hygiene: pure comment lines are skipped across all 6 rules while Karate steps still scan', () => {
  const commented = [
    `// AKIAIOSFODNN7EXAMPLQ`,
    `# password = 'Zx9$kQ2mPw7vL'`,
    `/* Never hit https://api.acme.com/v1 */`,
    ` * ignoreHTTPSErrors: true`,
    `// http://api.partner-systems.io/v1`,
    `// console.log('token', token)`,
    `# jan.kowalski@gmail.com DE89 3704 0044 0532 0130 00`
  ].join('\n')

  assert.deepEqual(
    scanSecurityHygiene(commented, { productionDomains: ['api.acme.com'] }),
    []
  )

  // Karate `*` steps are NOT comment lines and must still fire
  const karateSteps = [
    `* configure ssl = true`,
    `* url 'https://api.acme.com/v1/orders'`,
    `* print 'token: ' + authToken`
  ].join('\n')
  const karateRules = new Set(scanSecurityHygiene(karateSteps, { productionDomains: ['api.acme.com'] }).map(i => i.rule))
  assert.ok(karateRules.has('tls-verification-disabled'))
  assert.ok(karateRules.has('production-target'))
  assert.ok(karateRules.has('secret-in-test-output'))
})

test('P0 #7 production-target: exact hostname match for plain entries; subdomain match only for *.wildcard entries', () => {
  const opts = { productionDomains: ['api.acme.com'] }
  assert.equal(
    scanSecurityHygiene(`await request.get('https://staging.api.acme.com/v1')`, opts).filter(i => i.rule === 'production-target').length,
    0,
    'staging.api.acme.com must not match plain api.acme.com'
  )
  assert.equal(
    scanSecurityHygiene(`await request.get('https://staging.example.com/proxy/api.acme.com')`, opts).filter(i => i.rule === 'production-target').length,
    0,
    'domain appearing only in URL path must not match'
  )
  assert.equal(
    scanSecurityHygiene(`await request.get('https://api.acme.com:8443/v1')`, opts).filter(i => i.rule === 'production-target').length,
    1
  )

  const wildcardOpts = { productionDomains: ['*.acme.com'] }
  assert.equal(
    scanSecurityHygiene(`await request.get('https://staging.api.acme.com/v1')`, wildcardOpts).filter(i => i.rule === 'production-target').length,
    1
  )
  assert.equal(
    scanSecurityHygiene(`await request.get('https://acme.com/v1')`, wildcardOpts).filter(i => i.rule === 'production-target').length,
    0,
    'apex acme.com must not match *.acme.com wildcard'
  )
})

test('P0 #7 secret-in-test-output: plain string literal logs are not flagged; variable, property, and template interpolations are flagged', () => {
  for (const safe of [
    `console.log('missing password header returned 401')`,
    `console.warn("API key header missing", "skipping")`,
    'console.log(`invalid bearer token returned 401`)',
    `System.out.println("missing authorization cookie");`,
    `  * print 'missing password header returned 401'`,
    `console.log('missing password header returned', res.status)`
  ]) {
    assert.equal(
      scanSecurityHygiene(safe).filter(i => i.rule === 'secret-in-test-output').length,
      0,
      `should not flag plain log: ${safe}`
    )
  }

  for (const leaky of [
    `console.log('token', token)`,
    `console.log(user.password)`,
    'console.log(`bearer ${jwtToken}`)',
    `console.log(res.headers['authorization'])`,
    `console.log('token', await res.text())`,
    `  * print 'token: ' + authToken`
  ]) {
    assert.equal(
      scanSecurityHygiene(leaky).filter(i => i.rule === 'secret-in-test-output').length,
      1,
      `should flag secret output: ${leaky}`
    )
  }
})

test('P0 #7 ai-app: avoids false match on "order completion" and exempts toBeLessThanOrEqual(1) when paired with a numeric floor', () => {
  assert.equal(LLM_SIGNAL.test('test("verifies order completion message", async () => {})'), false)
  assert.equal(
    scanAiApp([
      `test('verifies order completion flow', async () => {`,
      `  expect(body.content).toBe('Your order has been completed and shipped to your address.')`,
      `  expect(score).toBeGreaterThan(0)`,
      `})`
    ].join('\n')).length,
    0
  )

  for (const signal of [
    'POST /v1/chat/completions',
    'client.createCompletion({ prompt })',
    'textCompletion(input)',
    'completion.choices[0].message',
    'client.completions.create({ model })'
  ]) {
    assert.equal(LLM_SIGNAL.test(signal), true, `expected LLM_SIGNAL match for: ${signal}`)
  }

  // Paired with a real numeric floor threshold -> toBeLessThanOrEqual(1) must NOT fire
  const goodEval = [
    `import OpenAI from 'openai'`,
    `expect(score).toBeGreaterThanOrEqual(0.85)`,
    `expect(score).toBeLessThanOrEqual(1)`
  ].join('\n')
  assert.deepEqual(scanAiApp(goodEval), [])

  const goodEvalGt = [
    `import OpenAI from 'openai'`,
    `expect(accuracy).toBeGreaterThan(0.7)`,
    `expect(accuracy).toBeLessThanOrEqual(1)`
  ].join('\n')
  assert.deepEqual(scanAiApp(goodEvalGt), [])

  // Without a numeric floor (or with only > 0), toBeLessThanOrEqual(1) MUST still fire
  const badUpperOnly = [
    `import OpenAI from 'openai'`,
    `expect(score).toBeLessThanOrEqual(1)`
  ].join('\n')
  assert.equal(scanAiApp(badUpperOnly).filter(i => i.rule === 'eval-without-baseline').length, 1)

  const badZeroFloor = [
    `import OpenAI from 'openai'`,
    `expect(score).toBeGreaterThan(0)`,
    `expect(score).toBeLessThanOrEqual(1)`
  ].join('\n')
  assert.ok(scanAiApp(badZeroFloor).filter(i => i.rule === 'eval-without-baseline').length >= 1)

  // Cross-framework parity: Cypress/Chai, Karate, and Java/Selenium
  const chaiBad = `import OpenAI from 'openai'\nexpect(body.content).to.equal('Hello! How can I help you with your account today?')\nexpect(score).to.be.above(0)`
  assert.deepEqual(scanAiApp(chaiBad).map(i => i.rule).sort(), ['eval-without-baseline', 'nondeterministic-exact-match'])

  const karateBad = `Feature: LLM\nScenario: Checks openai\n  * match response.content == 'Hello! How can I help you with your account today?'\n  * assert score > 0`
  assert.deepEqual(scanAiApp(karateBad).map(i => i.rule).sort(), ['eval-without-baseline', 'nondeterministic-exact-match'])

  const javaBad = `import com.openai.OpenAIClient;\nassertEquals("Hello! How can I help you with your account today?", response.content);\nassertTrue(score > 0);`
  assert.deepEqual(scanAiApp(javaBad).map(i => i.rule).sort(), ['eval-without-baseline', 'nondeterministic-exact-match'])
})

// ── 4. A3 — karate-data-variation-duplicate defaultOff: true & severity info ─

test('A3 karate-data-variation-duplicate: defaultOff info by default, fires with info when opted in via .testpulse/config.json', async () => {
  assert.equal(RULE_REGISTRY['karate-data-variation-duplicate'].defaultOff, true)
  assert.equal(RULE_REGISTRY['karate-data-variation-duplicate'].severity, 'info')

  const feature = [
    'Feature: Orders',
    'Scenario: Create order with quantity zero',
    "  Given url 'https://staging.example.com/orders'",
    '  And request { quantity: 0 }',
    '  When method post',
    '  Then status 400',
    '',
    'Scenario: Create order with quantity over limit',
    "  Given url 'https://staging.example.com/orders'",
    '  And request { quantity: 999 }',
    '  When method post',
    '  Then status 400'
  ].join('\n')

  await withTempFiles({ 'orders.feature': feature }, async (dir) => {
    const defaultOut = await analyzeDirectory(dir, { skipIgnores: true })
    assert.deepEqual(
      defaultOut.results.flatMap(r => r.issues).filter(i => i.rule === 'karate-data-variation-duplicate'),
      [],
      'must be silent by default'
    )
  })

  await withTempFiles({
    'orders.feature': feature,
    '.testpulse/config.json': JSON.stringify({
      rules: { 'karate-data-variation-duplicate': { severity: 'info' } }
    })
  }, async (dir) => {
    const optInOut = await analyzeDirectory(dir, { skipIgnores: true })
    const hits = optInOut.results.flatMap(r => r.issues).filter(i => i.rule === 'karate-data-variation-duplicate')
    assert.ok(hits.length >= 2, `expected opt-in hits, got ${hits.length}`)
    assert.ok(hits.every(h => h.severity === 'info'))
  })
})

// ── 5. P0 #9 — RULE_REGISTRY.frameworks truthfulness + 56/56 rule execution ──

test('P0 #9 RULE_REGISTRY.frameworks matches actual parser wiring', () => {
  assert.equal(Object.keys(RULE_REGISTRY).length, 56)

  // No Cucumber parser invokes no-assertion
  assert.ok(!RULE_REGISTRY['no-assertion'].frameworks.includes('cucumber'))
  assert.deepEqual(RULE_REGISTRY['no-assertion'].frameworks, ['playwright', 'cypress', 'vitest', 'jest'])

  // Feature-level rules that run on both Karate and Cucumber .feature files
  for (const id of [
    'karate-empty-scenario',
    'karate-duplicate-scenario',
    'karate-data-variation-duplicate',
    'karate-hardcoded-auth-token',
    'karate-generic-scenario-name',
    'karate-hardcoded-localhost-url',
    'karate-repeated-setup'
  ]) {
    assert.deepEqual(RULE_REGISTRY[id].frameworks, ['karate', 'cucumber'], `${id} must list karate and cucumber`)
  }

  // Karate-DSL-only rules must NOT claim cucumber
  for (const id of [
    'karate-no-assertion',
    'karate-explicit-sleep',
    'karate-hardcoded-uuid',
    'karate-unchecked-http-call',
    'karate-duplicate-assertion',
    'karate-configure-retry-in-scenario',
    'karate-endpoint-coverage-overlap',
    'karate-print-in-test',
    'karate-excessive-retry-window',
    'karate-retry-plus-sleep',
    'karate-status-only-success'
  ]) {
    assert.deepEqual(RULE_REGISTRY[id].frameworks, ['karate'], `${id} must only list karate`)
  }

  // Cucumber TS step parser invokes these Playwright/Cucumber AST rules
  for (const id of ['no-hard-wait', 'missing-await', 'no-css-selector', 'cucumber-empty-step-body', 'cucumber-console-in-step']) {
    assert.ok(RULE_REGISTRY[id].frameworks.includes('cucumber'), `${id} must include cucumber`)
  }

  // analyzer.ts runs parseSeleniumJava on both selenium-java and cucumber-java
  for (const id of [
    'selenium-no-assertion',
    'selenium-thread-sleep',
    'selenium-empty-catch',
    'selenium-tautological-assertion',
    'selenium-implicit-plus-explicit-wait'
  ]) {
    assert.deepEqual(RULE_REGISTRY[id].frameworks, ['selenium', 'cucumber'], `${id} must list selenium and cucumber`)
  }
})

test('P0 #9 critical cucumber-empty-step-body & cucumber-java-empty-step-body: bad fires critical, good passes cleanly', () => {
  const badTs = `import { Given, When, Then } from '@cucumber/cucumber'
Then('the order is confirmed', async function () {})`
  const tsBadHits = parseCucumberSteps(badTs, 'orders.steps.ts').filter(i => i.rule === 'cucumber-empty-step-body')
  assert.equal(tsBadHits.length, 1)
  assert.equal(tsBadHits[0].severity, 'critical')

  const goodTs = `import { Then } from '@cucumber/cucumber'
Then('the order is confirmed', async function () {
  await this.assertConfirmed()
})`
  assert.deepEqual(
    parseCucumberSteps(goodTs, 'orders.steps.ts').filter(i => i.rule === 'cucumber-empty-step-body'),
    []
  )

  const badJava = `import io.cucumber.java.en.Then;
public class OrderSteps {
  @Then("the order is confirmed")
  public void orderConfirmed() {}
}`
  const javaBadHits = parseCucumberJava(badJava, 'OrderSteps.java').filter(i => i.rule === 'cucumber-java-empty-step-body')
  assert.equal(javaBadHits.length, 1)
  assert.equal(javaBadHits[0].severity, 'critical')

  const goodJava = `import io.cucumber.java.en.Then;
public class OrderSteps {
  @Then("the order is confirmed")
  public void orderConfirmed() {
    assertTrue(orderService.isConfirmed());
  }
}`
  assert.deepEqual(
    parseCucumberJava(goodJava, 'OrderSteps.java').filter(i => i.rule === 'cucumber-java-empty-step-body'),
    []
  )
})

interface RuleCase {
  id: string
  expectedSeverity: IssueSeverity
  runBad: () => Promise<Array<{ rule: string; severity: IssueSeverity }>>
  runGood: () => Promise<Array<{ rule: string; severity: IssueSeverity }>>
}

const pw = (body: string) => `import { test, expect } from '@playwright/test'\n${body}\n`
const runPw = async (src: string) => parsePlaywright(src, 'sample.spec.ts')
const runK = async (src: string) => parseKarate(src, 'sample.feature')
const runCts = async (src: string) => parseCucumberSteps(src, 'sample.steps.ts')
const runCjava = async (src: string) => parseCucumberJava(src, 'SampleSteps.java')
const runSel = async (src: string) => parseSeleniumJava(src, 'SampleTest.java')
const runDir = async (files: Record<string, string>) => {
  let issues: Array<{ rule: string; severity: IssueSeverity }> = []
  await withTempFiles(files, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    issues = out.results.flatMap(r => r.issues)
  })
  return issues
}

test('P0 #9 56/56 rule execution coverage: every registered rule fires on bad input and stays silent on good input', async () => {
  const realSecret = 'Zq8vTr2LmP9xKd4w'
  const cases: RuleCase[] = [
    // Playwright / TS-JS core & AI-slop
    {
      id: 'no-assertion', expectedSeverity: 'critical',
      runBad: () => runPw(pw(`test('loads dashboard', async ({ page }) => { await page.goto('/dash') })`)),
      runGood: () => runPw(pw(`test('loads dashboard', async ({ page }) => { await page.goto('/dash'); await expect(page).toHaveURL(/dash/) })`))
    },
    {
      id: 'no-hard-wait', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('waits for modal', async ({ page }) => { await page.waitForTimeout(1000); expect(1).toBe(1) })`)),
      runGood: () => runPw(pw(`test('waits for modal', async ({ page }) => { await expect(page.getByRole('dialog')).toBeVisible() })`))
    },
    {
      id: 'missing-await', expectedSeverity: 'critical',
      runBad: () => runPw(pw(`test('fills form', async ({ page }) => { page.fill('#email', 'qa@example.com'); await expect(page.locator('#email')).toHaveValue('qa@example.com') })`)),
      runGood: () => runPw(pw(`test('fills form', async ({ page }) => { await page.fill('#email', 'qa@example.com'); await expect(page.locator('#email')).toHaveValue('qa@example.com') })`))
    },
    {
      id: 'no-css-selector', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('clicks save button', async ({ page }) => { await page.locator('.btn-primary').click(); await expect(page.getByRole('alert')).toBeVisible() })`)),
      runGood: () => runPw(pw(`test('clicks save button', async ({ page }) => { await page.getByRole('button', { name: 'Save' }).click(); await expect(page.getByRole('alert')).toBeVisible() })`))
    },
    {
      id: 'no-generic-name', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('test', async ({ page }) => { await expect(page.getByRole('main')).toBeVisible() })`)),
      runGood: () => runPw(pw(`test('renders main landmark after login', async ({ page }) => { await expect(page.getByRole('main')).toBeVisible() })`))
    },
    {
      id: 'playwright-test-only', expectedSeverity: 'critical',
      runBad: () => runPw(pw(`test.only('focused test', async ({ page }) => { await expect(page.getByRole('main')).toBeVisible() })`)),
      runGood: () => runPw(pw(`test('normal test', async ({ page }) => { await expect(page.getByRole('main')).toBeVisible() })`))
    },
    {
      id: 'playwright-conditional-in-test', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('branches on banner', async ({ page }) => { if (await page.getByRole('banner').isVisible()) { await page.getByRole('button').click() } await expect(page.getByRole('main')).toBeVisible() })`)),
      runGood: () => runPw(pw(`test('asserts banner state', async ({ page }) => { await expect(page.getByRole('main')).toBeVisible() })`))
    },
    {
      id: 'playwright-hardcoded-timeout', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('slow flow', async ({ page }) => { test.setTimeout(60000); await expect(page.getByRole('main')).toBeVisible() })`)),
      runGood: () => runPw(pw(`test('normal flow', async ({ page }) => { test.setTimeout(15000); await expect(page.getByRole('main')).toBeVisible() })`))
    },
    {
      id: 'tautological-assertion', expectedSeverity: 'critical',
      runBad: () => runPw(pw(`test('always passes', async () => { expect(true).toBe(true) })`)),
      runGood: () => runPw(pw(`test('checks value', async () => { const n = 1 + 1; expect(n).toBe(2) })`))
    },
    {
      id: 'swallowed-error', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('hides failure', async ({ page }) => { try { await page.goto('/') } catch {} await expect(page.getByRole('main')).toBeVisible() })`)),
      runGood: () => runPw(pw(`test('handles cleanly', async ({ page }) => { await page.goto('/'); await expect(page.getByRole('main')).toBeVisible() })`))
    },
    {
      id: 'commented-out-assertion', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('commented check', async ({ page }) => {\n  // expect(page.getByText('ok')).toBeVisible()\n  await expect(page.getByRole('main')).toBeVisible()\n})`)),
      runGood: () => runPw(pw(`test('active check', async ({ page }) => {\n  await expect(page.getByRole('main')).toBeVisible()\n})`))
    },
    {
      id: 'weak-assertion-only', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('weak check', async ({ request }) => { const r = await request.get('/items'); expect(r).toBeDefined() })`)),
      runGood: () => runPw(pw(`test('strong check', async ({ request }) => { const r = await request.get('/items'); expect(r.status()).toBe(200); expect(await r.json()).toEqual([]) })`))
    },
    {
      id: 'snapshot-only', expectedSeverity: 'info',
      runBad: () => runPw(pw(`test('snapshot only', async ({ page }) => { await page.goto('/'); expect(await page.content()).toMatchSnapshot('home.html') })`)),
      runGood: () => runPw(pw(`test('semantic check', async ({ page }) => { await page.goto('/'); await expect(page.getByRole('heading')).toHaveText('Home') })`))
    },
    {
      id: 'happy-path-only', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('gets items', async ({ request }) => { const r = await request.get('/items'); expect(r.status()).toBe(200); expect((await r.json()).length).toBeGreaterThan(0) })\ntest('creates item', async ({ request }) => { const r = await request.post('/items'); expect(r.status()).toBe(201); expect((await r.json()).id).toBeTruthy() })`)),
      runGood: () => runPw(pw(`test('gets items', async ({ request }) => { const r = await request.get('/items'); expect(r.status()).toBe(200); expect((await r.json()).length).toBeGreaterThan(0) })\ntest('rejects unauthenticated', async ({ request }) => { const r = await request.get('/items'); expect(r.status()).toBe(401) })`))
    },
    {
      id: 'name-body-mismatch', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('returns 401 when token is expired', async ({ request }) => { const r = await request.get('/me'); expect(r.status()).toBe(200) })`)),
      runGood: () => runPw(pw(`test('returns 401 when token is expired', async ({ request }) => { const r = await request.get('/me'); expect(r.status()).toBe(401) })`))
    },
    {
      id: 'copy-paste-variant', expectedSeverity: 'warning',
      runBad: () => runPw(pw([
        `test('rejects amount 10', async ({ request }) => { const r = await request.post('/x', { data: { amount: 10 } }); expect(r.status()).toBe(400) })`,
        `test('rejects amount 20', async ({ request }) => { const r = await request.post('/x', { data: { amount: 20 } }); expect(r.status()).toBe(400) })`
      ].join('\n'))),
      runGood: () => runPw(pw(`for (const amount of [10, 20]) { test(\`rejects amount \${amount}\`, async ({ request }) => { const r = await request.post('/x', { data: { amount } }); expect(r.status()).toBe(400) }) }`))
    },
    {
      id: 'broad-status-assertion', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('checks api', async ({ request }) => { const r = await request.get('/items'); expect(r.status()).toBeLessThan(500) })`)),
      runGood: () => runPw(pw(`test('checks api', async ({ request }) => { const r = await request.get('/items'); expect(r.status()).toBe(200); expect(await r.json()).toEqual([]) })`))
    },
    {
      id: 'overmocked-e2e', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('shows profile', async ({ page }) => { await page.route('**/api/profile', r => r.fulfill({ status: 200, json: { name: 'Ada' } })); await page.goto('/profile'); await expect(page.getByText('Ada')).toBeVisible() })`)),
      runGood: () => runPw(pw(`test('shows profile', async ({ page }) => { await page.goto('/profile'); await page.getByRole('button', { name: 'Edit' }).click(); await expect(page.getByRole('textbox')).toBeVisible() })`))
    },
    {
      id: 'status-only-success', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('creates widget', async ({ request }) => { const r = await request.post('/widgets', { data: { name: 'a' } }); expect(r.status()).toBe(201) })`)),
      runGood: () => runPw(pw(`test('creates widget', async ({ request }) => { const r = await request.post('/widgets', { data: { name: 'a' } }); expect(r.status()).toBe(201); expect((await r.json()).name).toBe('a') })`))
    },
    {
      id: 'vacuous-loop-assertion', expectedSeverity: 'warning',
      runBad: () => runPw(pw(`test('all items have ids', async ({ request }) => { const r = await request.get('/items'); const items = await r.json(); for (const item of items) { expect(item.id).toBeTruthy() } })`)),
      runGood: () => runPw(pw(`test('all items have ids', async ({ request }) => { const r = await request.get('/items'); const items = await r.json(); expect(items.length).toBeGreaterThan(0); for (const item of items) { expect(item.id).toBeTruthy() } })`))
    },

    // Karate rules (18)
    {
      id: 'karate-no-assertion', expectedSeverity: 'critical',
      runBad: () => runK(`Feature: F\nScenario: Fetches item without check\n  Given url 'https://staging.example.com/items'\n  When method get`),
      runGood: () => runK(`Feature: F\nScenario: Fetches item with check\n  Given url 'https://staging.example.com/items'\n  When method get\n  Then status 200\n  And match response == '#array'`)
    },
    {
      id: 'karate-empty-scenario', expectedSeverity: 'critical',
      runBad: () => runK(`Feature: F\nScenario: Empty placeholder\nScenario: Real test\n  Given url 'https://staging.example.com/x'\n  When method get\n  Then status 200`),
      runGood: () => runK(`Feature: F\nScenario: Real test\n  Given url 'https://staging.example.com/x'\n  When method get\n  Then status 200\n  And match response.ok == true`)
    },
    {
      id: 'karate-explicit-sleep', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Sleeps explicitly\n  Given url 'https://staging.example.com/x'\n  * eval java.lang.Thread.sleep(500)\n  When method get\n  Then status 200\n  And match response.ok == true`),
      runGood: () => runK(`Feature: F\nScenario: Polls cleanly\n  Given url 'https://staging.example.com/x'\n  When method get\n  Then status 200\n  And match response.ok == true`)
    },
    {
      id: 'karate-hardcoded-auth-token', expectedSeverity: 'critical',
      runBad: () => runK(`Feature: F\nScenario: Hardcoded token\n  Given url 'https://staging.example.com/x'\n  * header Authorization = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.${realSecret}'\n  When method get\n  Then status 200`),
      runGood: () => runK(`Feature: F\nScenario: Placeholder token\n  Given url 'https://staging.example.com/x'\n  * header x-api-key = 'dummy-test-api-key-placeholder-12345'\n  When method get\n  Then status 401`)
    },
    {
      id: 'karate-hardcoded-uuid', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Creates with literal UUID\n  Given url 'https://staging.example.com/items'\n  And request { id: '550e8400-e29b-41d4-a716-446655440000' }\n  When method post\n  Then status 201\n  And match response.id == '#uuid'`),
      runGood: () => runK(`Feature: F\nScenario: Creates with generated UUID\n  Given url 'https://staging.example.com/items'\n  And def id = karate.uuid()\n  And request { id: '#(id)' }\n  When method post\n  Then status 201\n  And match response.id == id`)
    },
    {
      id: 'karate-hardcoded-localhost-url', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Calls localhost directly\n  Given url 'http://localhost:8080/items'\n  When method get\n  Then status 200\n  And match response == '#array'`),
      runGood: () => runK(`Feature: F\nScenario: Uses baseUrl from config\n  Given url baseUrl\n  And path 'items'\n  When method get\n  Then status 200\n  And match response == '#array'`)
    },
    {
      id: 'karate-generic-scenario-name', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: test\n  Given url baseUrl\n  When method get\n  Then status 200\n  And match response.ok == true`),
      runGood: () => runK(`Feature: F\nScenario: Lists published items\n  Given url baseUrl\n  When method get\n  Then status 200\n  And match response.ok == true`)
    },
    {
      id: 'karate-repeated-setup', expectedSeverity: 'warning',
      runBad: () => runK([
        'Feature: F',
        'Scenario: First check',
        '  Given url baseUrl',
        '  And header Accept = "application/json"',
        '  And path "items"',
        '  When method get',
        '  Then status 200',
        'Scenario: Second check',
        '  Given url baseUrl',
        '  And header Accept = "application/json"',
        '  And path "items"',
        '  When method post',
        '  Then status 201',
        'Scenario: Third check',
        '  Given url baseUrl',
        '  And header Accept = "application/json"',
        '  And path "items"',
        '  When method delete',
        '  Then status 204'
      ].join('\n')),
      runGood: () => runK([
        'Feature: F',
        'Background:',
        '  * url baseUrl',
        '  * header Accept = "application/json"',
        'Scenario: First check',
        '  Given path "items"',
        '  When method get',
        '  Then status 200'
      ].join('\n'))
    },
    {
      id: 'karate-unchecked-http-call', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Unchecked first call\n  Given url baseUrl\n  And path 'items'\n  When method post\n  Given path 'other'\n  When method get\n  Then status 200\n  And match response.ok == true`),
      runGood: () => runK(`Feature: F\nScenario: Checked calls\n  Given url baseUrl\n  And path 'items'\n  When method post\n  Then status 201\n  Given path 'other'\n  When method get\n  Then status 200\n  And match response.ok == true`)
    },
    {
      id: 'karate-duplicate-scenario', expectedSeverity: 'warning',
      runBad: () => runDir({
        'dup.feature': [
          'Feature: F',
          'Scenario: Lists active items',
          '  Given url baseUrl',
          "  And path 'items'",
          '  When method get',
          '  Then status 200',
          '  And match response == "#array"',
          'Scenario: Lists active items again',
          '  Given url baseUrl',
          "  And path 'items'",
          '  When method get',
          '  Then status 200',
          '  And match response == "#array"'
        ].join('\n')
      }),
      runGood: () => runDir({
        'unique.feature': [
          'Feature: F',
          'Scenario: Lists active items',
          '  Given url baseUrl',
          "  And path 'items'",
          '  When method get',
          '  Then status 200',
          '  And match response == "#array"'
        ].join('\n')
      })
    },
    {
      id: 'karate-data-variation-duplicate', expectedSeverity: 'info',
      runBad: () => runDir({
        '.testpulse/config.json': JSON.stringify({ rules: { 'karate-data-variation-duplicate': { off: false } } }),
        'var.feature': [
          'Feature: F',
          'Scenario: Rejects count zero',
          '  Given url baseUrl',
          '  And request { count: 0 }',
          '  When method post',
          '  Then status 400',
          'Scenario: Rejects count over limit',
          '  Given url baseUrl',
          '  And request { count: 999 }',
          '  When method post',
          '  Then status 400'
        ].join('\n')
      }),
      runGood: () => runDir({
        '.testpulse/config.json': JSON.stringify({ rules: { 'karate-data-variation-duplicate': { off: false } } }),
        'outline.feature': [
          'Feature: F',
          'Scenario Outline: Rejects invalid count <count>',
          '  Given url baseUrl',
          '  And request { count: <count> }',
          '  When method post',
          '  Then status 400',
          '  Examples:',
          '    | count |',
          '    | 0     |',
          '    | -1    |'
        ].join('\n')
      })
    },
    {
      id: 'karate-duplicate-assertion', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Repeats assertion\n  Given url baseUrl\n  When method get\n  Then status 200\n  And match response.id == 1\n  And match response.id == 1`),
      runGood: () => runK(`Feature: F\nScenario: Checks distinct fields\n  Given url baseUrl\n  When method get\n  Then status 200\n  And match response.id == 1\n  And match response.name == 'alpha'`)
    },
    {
      id: 'karate-configure-retry-in-scenario', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Ad-hoc retry\n  Given url baseUrl\n  * configure retry = { count: 3, interval: 1000 }\n  When method get\n  Then status 200\n  And match response.ok == true`),
      runGood: () => runK(`Feature: F\nBackground:\n  * configure retry = { count: 3, interval: 1000 }\nScenario: Uses background retry\n  Given url baseUrl\n  When method get\n  Then status 200\n  And match response.ok == true`)
    },
    {
      id: 'karate-endpoint-coverage-overlap', expectedSeverity: 'info',
      runBad: () => runDir({
        '.testpulse/config.json': JSON.stringify({ rules: { 'karate-endpoint-coverage-overlap': { off: false } } }),
        'overlap.feature': [
          'Feature: F',
          'Scenario: Checks users list first',
          "  Given url 'https://staging.example.com/users'",
          '  When method get',
          '  Then status 200',
          '  And match response == "#array"',
          'Scenario: Checks users list second',
          "  Given url 'https://staging.example.com/users'",
          '  And param active = true',
          '  When method get',
          '  Then status 200',
          '  And match response[0].id == "#notnull"',
          'Scenario: Checks users list third',
          "  Given url 'https://staging.example.com/users'",
          '  And param role = "admin"',
          '  When method get',
          '  Then status 200',
          '  And match response[0].role == "admin"'
        ].join('\n')
      }),
      runGood: () => runDir({
        '.testpulse/config.json': JSON.stringify({ rules: { 'karate-endpoint-coverage-overlap': { off: false } } }),
        'single.feature': [
          'Feature: F',
          'Scenario: Checks users list once',
          "  Given url 'https://staging.example.com/users'",
          '  When method get',
          '  Then status 200',
          '  And match response == "#array"'
        ].join('\n')
      })
    },
    {
      id: 'karate-print-in-test', expectedSeverity: 'info',
      runBad: () => runK(`Feature: F\nScenario: Debug print\n  Given url baseUrl\n  When method get\n  * print response\n  Then status 200\n  And match response.ok == true`),
      runGood: () => runK(`Feature: F\nScenario: Clean test\n  Given url baseUrl\n  When method get\n  Then status 200\n  And match response.ok == true`)
    },
    {
      id: 'karate-excessive-retry-window', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Long retry window\n  Given url baseUrl\n  * configure retry = { count: 20, interval: 5000 }\n  When method get\n  Then status 200\n  And match response.ok == true`),
      runGood: () => runK(`Feature: F\nScenario: Short retry window\n  Given url baseUrl\n  * configure retry = { count: 5, interval: 2000 }\n  When method get\n  Then status 200\n  And match response.ok == true`)
    },
    {
      id: 'karate-retry-plus-sleep', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Both retry and sleep\n  Given url baseUrl\n  * configure retry = { count: 3, interval: 1000 }\n  * eval java.lang.Thread.sleep(500)\n  When method get\n  Then status 200\n  And match response.ok == true`),
      runGood: () => runK(`Feature: F\nScenario: Retry only\n  Given url baseUrl\n  * configure retry = { count: 3, interval: 1000 }\n  When method get\n  Then status 200\n  And match response.ok == true`)
    },
    {
      id: 'karate-status-only-success', expectedSeverity: 'warning',
      runBad: () => runK(`Feature: F\nScenario: Creates widget\n  Given url baseUrl\n  And request { name: 'a' }\n  When method post\n  Then status 201`),
      runGood: () => runK(`Feature: F\nScenario: Creates widget\n  Given url baseUrl\n  And request { name: 'a' }\n  When method post\n  Then status 201\n  And match response.name == 'a'`)
    },

    // Cucumber TS & Java rules (5)
    {
      id: 'cucumber-empty-step-body', expectedSeverity: 'critical',
      runBad: () => runCts(`import { Then } from '@cucumber/cucumber'\nThen('order is paid', async function () {})`),
      runGood: () => runCts(`import { Then } from '@cucumber/cucumber'\nThen('order is paid', async function () { await this.checkPaid() })`)
    },
    {
      id: 'cucumber-console-in-step', expectedSeverity: 'info',
      runBad: () => runCts(`import { When } from '@cucumber/cucumber'\nWhen('I submit', async function () { console.log('submitting') })`),
      runGood: () => runCts(`import { When } from '@cucumber/cucumber'\nWhen('I submit', async function () { await this.submit() })`)
    },
    {
      id: 'cucumber-java-empty-step-body', expectedSeverity: 'critical',
      runBad: () => runCjava(`import io.cucumber.java.en.Then;\npublic class S { @Then("ok") public void ok() {} }`),
      runGood: () => runCjava(`import io.cucumber.java.en.Then;\npublic class S { @Then("ok") public void ok() { assertTrue(order.isPaid()); } }`)
    },
    {
      id: 'cucumber-java-explicit-sleep', expectedSeverity: 'warning',
      runBad: () => runCjava(`import io.cucumber.java.en.When;\npublic class S { @When("wait") public void w() throws Exception { Thread.sleep(500); } }`),
      runGood: () => runCjava(`import io.cucumber.java.en.When;\npublic class S { @When("wait") public void w() { waitForReady(); } }`)
    },
    {
      id: 'cucumber-java-print-in-step', expectedSeverity: 'info',
      runBad: () => runCjava(`import io.cucumber.java.en.When;\npublic class S { @When("log") public void l() { System.out.println("dbg"); } }`),
      runGood: () => runCjava(`import io.cucumber.java.en.When;\npublic class S { @When("log") public void l() { submitForm(); } }`)
    },

    // Security hygiene rules (6)
    {
      id: 'hardcoded-secret', expectedSeverity: 'critical',
      runBad: async () => scanSecurityHygiene(`const k = 'AKIAIOSFODNN7EXAMPLQ'`),
      runGood: async () => scanSecurityHygiene(`const k = process.env.AWS_KEY`)
    },
    {
      id: 'tls-verification-disabled', expectedSeverity: 'warning',
      runBad: async () => scanSecurityHygiene(`test.use({ ignoreHTTPSErrors: true })`),
      runGood: async () => scanSecurityHygiene(`test.use({ ignoreHTTPSErrors: false })`)
    },
    {
      id: 'production-target', expectedSeverity: 'critical',
      runBad: async () => scanSecurityHygiene(`await request.get('https://api.acme.com/v1')`, { productionDomains: ['api.acme.com'] }),
      runGood: async () => scanSecurityHygiene(`await request.get('https://staging.api.acme.com/v1')`, { productionDomains: ['api.acme.com'] })
    },
    {
      id: 'real-looking-pii', expectedSeverity: 'warning',
      runBad: async () => scanSecurityHygiene(`const email = 'jan.kowalski@gmail.com'`),
      runGood: async () => scanSecurityHygiene(`const email = 'qa@example.com'`)
    },
    {
      id: 'secret-in-test-output', expectedSeverity: 'warning',
      runBad: async () => scanSecurityHygiene(`console.log('token', authToken)`),
      runGood: async () => scanSecurityHygiene(`console.log('missing password header returned 401')`)
    },
    {
      id: 'insecure-http', expectedSeverity: 'info',
      runBad: async () => scanSecurityHygiene(`const u = 'http://api.partner-systems.io/v1'`),
      runGood: async () => scanSecurityHygiene(`const u = 'https://api.partner-systems.io/v1'`)
    },

    // AI-app rules (2)
    {
      id: 'nondeterministic-exact-match', expectedSeverity: 'warning',
      runBad: async () => scanAiApp(`import OpenAI from 'openai'\nexpect(body.content).toBe('Hello! How can I help you with your account today?')`),
      runGood: async () => scanAiApp(`import OpenAI from 'openai'\nexpect(body.content).toMatch(/account/i)`)
    },
    {
      id: 'eval-without-baseline', expectedSeverity: 'warning',
      runBad: async () => scanAiApp(`import OpenAI from 'openai'\nexpect(score).toBeGreaterThan(0)`),
      runGood: async () => scanAiApp(`import OpenAI from 'openai'\nexpect(score).toBeGreaterThanOrEqual(0.85)\nexpect(score).toBeLessThanOrEqual(1)`)
    },

    // Selenium Java rules (5)
    {
      id: 'selenium-no-assertion', expectedSeverity: 'warning',
      runBad: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void opens(WebDriver d) { d.get("/x"); } }`),
      runGood: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void opens(WebDriver d) { d.get("/x"); assertEquals("Home", d.getTitle()); } }`)
    },
    {
      id: 'selenium-thread-sleep', expectedSeverity: 'warning',
      runBad: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void waits(WebDriver d) throws Exception { Thread.sleep(500); assertTrue(d.getTitle().length() > 0); } }`),
      runGood: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void waits(WebDriver d) { new WebDriverWait(d, 5).until(x -> true); } }`)
    },
    {
      id: 'selenium-empty-catch', expectedSeverity: 'warning',
      runBad: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void catches(WebDriver d) { try { d.get("/"); } catch (Exception e) {} assertEquals("x", d.getTitle()); } }`),
      runGood: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void catches(WebDriver d) { try { d.get("/"); } catch (Exception ignored) {} assertEquals("x", d.getTitle()); } }`)
    },
    {
      id: 'selenium-tautological-assertion', expectedSeverity: 'critical',
      runBad: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void taut(WebDriver d) { assertTrue(true); } }`),
      runGood: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void real(WebDriver d) { assertTrue(d.getTitle().contains("App")); } }`)
    },
    {
      id: 'selenium-implicit-plus-explicit-wait', expectedSeverity: 'warning',
      runBad: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void mixed(WebDriver d) { d.manage().timeouts().implicitlyWait(5, TimeUnit.SECONDS); new WebDriverWait(d, 5).until(x -> true); } }`),
      runGood: () => runSel(`import org.openqa.selenium.WebDriver;\npublic class T { @Test public void explicitOnly(WebDriver d) { new WebDriverWait(d, 5).until(x -> true); } }`)
    }
  ]

  // Guarantee exact 56/56 bijection with RULE_REGISTRY
  assert.deepEqual(
    cases.map(c => c.id).sort(),
    Object.keys(RULE_REGISTRY).sort(),
    'completeness matrix must cover every single registered rule'
  )

  for (const c of cases) {
    const badHits = (await c.runBad()).filter(i => i.rule === c.id)
    assert.ok(badHits.length >= 1, `bad case did not trigger ${c.id}`)
    assert.equal(badHits[0].severity, c.expectedSeverity, `unexpected severity for ${c.id}`)

    const goodHits = (await c.runGood()).filter(i => i.rule === c.id)
    assert.deepEqual(goodHits, [], `good case falsely triggered ${c.id}: ${JSON.stringify(goodHits)}`)
  }
})

// ── 6. Red-Team QA Blockers (v0.6.1 hardening) ──────────────────────────────

test('QA #1 karate-hardcoded-auth-token: Cucumber prose Basic words produce 0 issues; real Base64 user:password fires critical', () => {
  assert.equal(isBasicAuthCredential('AuthenticationSettingsPage'), false)
  assert.equal(isBasicAuthCredential('SubscriptionManagementPlan'), false)
  assert.equal(isBasicAuthCredential('dGVzdDp0ZXN0LXBhc3N3b3Jk'), false) // test:test-password
  assert.equal(isBasicAuthCredential('YWRtaW46c3VwZXJTZWNyZXQ5OSE='), true) // admin:superSecret99!

  const cucumberProse = [
    'Feature: Account settings',
    'Scenario: User views settings and plan',
    '  Given the user opens Basic AuthenticationSettingsPage',
    '  When the user selects Basic SubscriptionManagementPlan',
    '  Then the confirmation banner is visible'
  ].join('\n')

  assert.deepEqual(
    parseKarate(cucumberProse, 'settings.feature').filter(i => i.rule === 'karate-hardcoded-auth-token'),
    []
  )
  assert.deepEqual(
    scanSecurityHygiene(cucumberProse).filter(i => i.rule === 'hardcoded-secret'),
    []
  )

  const realBasic = 'Basic YWRtaW46c3VwZXJTZWNyZXQ5OSE=' // admin:superSecret99!
  const badFeature = [
    'Feature: Auth API',
    'Scenario: Sends hardcoded basic auth',
    "  Given url 'https://staging.example.com/v1/admin'",
    `  * header Authorization = '${realBasic}'`,
    '  When method get',
    '  Then status 200',
    '  And match response.ok == true'
  ].join('\n')

  const karateHits = parseKarate(badFeature, 'auth.feature').filter(i => i.rule === 'karate-hardcoded-auth-token')
  assert.equal(karateHits.length, 1)
  assert.equal(karateHits[0].severity, 'critical')

  const hygieneHits = scanSecurityHygiene(`const h = '${realBasic}'`).filter(i => i.rule === 'hardcoded-secret')
  assert.equal(hygieneHits.length, 1)
  assert.equal(hygieneHits[0].severity, 'critical')
})

test('QA #2 missing-await: JS collection chains and window/router navigation produce 0 issues; Playwright filter({ hasText }) and page.reload() fire critical', () => {
  const safeSrc = `import { test, expect } from '@playwright/test'
class ListHelper {
  items = [1, 0, 2]
  clean() {
    this.items.filter(Boolean).fill(0)
  }
}
test('non-Playwright collection and browser APIs', async () => {
  const items = [1, 0, 2]
  items.filter(Boolean).fill(0)
  const arr = { first: () => [1, 2] }
  arr.first().fill(0)
  new ListHelper().clean()
  window.location.reload()
  const router = { goBack() {}, goForward() {} }
  router.goBack()
  router.goForward()
  expect(items.length).toBe(3)
})`
  assert.deepEqual(
    parsePlaywright(safeSrc, 'safe-chains.spec.ts').filter(i => i.rule === 'missing-await'),
    []
  )

  const badSrc = `import { test } from '@playwright/test'
test('real Playwright chains and reload missing await', async ({ page }) => {
  page.locator('.row').filter({ hasText: 'x' }).first().click()
  const rows = page.getByRole('row')
  rows.filter({ hasText: 'x' }).click()
  page.reload()
  page.goBack()
  page.goForward()
})`
  const hits = parsePlaywright(badSrc, 'bad-chains.spec.ts').filter(i => i.rule === 'missing-await')
  assert.deepEqual(hits.map(h => h.line), [3, 5, 6, 7, 8])
  assert.ok(hits.every(h => h.severity === 'critical'))
})

test('QA #4 security-hygiene: multi-line block comments skipped, Karate cookie/string scanned, and diagnostic/boolean logs excluded', () => {
  // Multi-line block comment must produce 0 findings (even with prod domain + AWS key)
  const blockComment = [
    '/*',
    '  https://api.acme.com/v1',
    '  AKIAIOSFODNN7EXAMPLQ',
    '*/',
    'const ok = true'
  ].join('\n')
  assert.deepEqual(
    scanSecurityHygiene(blockComment, { productionDomains: ['api.acme.com'] }),
    []
  )

  // String literal containing /* must NOT open a block comment and swallow real leaks on next lines
  const fakeCommentStart = [
    `const pattern = 'https://a/*b'`,
    `const leaked = 'AKIAIOSFODNN7EXAMPLQ'`
  ].join('\n')
  const afterStringHits = scanSecurityHygiene(fakeCommentStart).filter(i => i.rule === 'hardcoded-secret')
  assert.equal(afterStringHits.length, 1)
  assert.equal(afterStringHits[0].line, 2)

  // Karate * cookie / * string steps must NOT be misclassified as JSDoc comments
  const karateSecrets = [
    '* cookie token = "AKIAIOSFODNN7EXAMPLQ"',
    '* string key = "AKIAIOSFODNN7EXAMPLQ"'
  ].join('\n')
  const karateHits = scanSecurityHygiene(karateSecrets).filter(i => i.rule === 'hardcoded-secret')
  assert.equal(karateHits.length, 2)
  assert.ok(karateHits.every(h => h.severity === 'critical'))

  // Diagnostic error strings and boolean/count variables must NOT fire secret-in-test-output
  for (const safe of [
    'console.log("invalid password", err)',
    'console.log("missing token", res.status)',
    'console.log("hasToken:", hasToken)',
    'console.log("tokenCount:", tokenCount)',
    'console.log(tokenLength)',
    'console.log(isPasswordValid)'
  ]) {
    assert.equal(
      scanSecurityHygiene(safe).filter(i => i.rule === 'secret-in-test-output').length,
      0,
      `should not flag diagnostic/boolean log: ${safe}`
    )
  }
})

test('QA #5 ai-app: per-subject local floor proximity (±25 lines) and comment-line skipping', () => {
  // Commented LLM signal and commented assertions must produce 0 findings
  const commentedOnly = [
    '// uses openai',
    '// expect(score).toBeGreaterThan(0)',
    '/* anthropic',
    '   expect(body.content).toBe("Hello! How can I help you with your account today?")',
    '*/',
    '# openai',
    'const ok = 1'
  ].join('\n')
  assert.deepEqual(scanAiApp(commentedOnly), [])

  // Different subjects: relevanceScore >= 0.8 must NOT exempt unguarded faithfulnessScore <= 1
  const differentSubjects = [
    `import OpenAI from 'openai'`,
    `expect(relevanceScore).toBeGreaterThanOrEqual(0.8)`,
    `expect(faithfulnessScore).toBeLessThanOrEqual(1)`
  ].join('\n')
  const diffHits = scanAiApp(differentSubjects).filter(i => i.rule === 'eval-without-baseline')
  assert.equal(diffHits.length, 1)
  assert.equal(diffHits[0].line, 3)

  // Same subject more than 25 lines away must NOT be exempted
  const spacer = Array.from({ length: 30 }, (_, idx) => `const step${idx} = ${idx}`).join('\n')
  const distantSameSubject = [
    `import OpenAI from 'openai'`,
    `expect(score).toBeGreaterThanOrEqual(0.8)`,
    spacer,
    `expect(score).toBeLessThanOrEqual(1)`
  ].join('\n')
  const distantHits = scanAiApp(distantSameSubject).filter(i => i.rule === 'eval-without-baseline')
  assert.equal(distantHits.length, 1)
  assert.equal(distantHits[0].line, 33)

  // Same subject within ±25 lines with positive floor -> 0 issues
  const localSameSubject = [
    `import OpenAI from 'openai'`,
    `expect(score).toBeGreaterThanOrEqual(0.8)`,
    `expect(score).toBeLessThanOrEqual(1)`
  ].join('\n')
  assert.deepEqual(scanAiApp(localSameSubject), [])

  // Chai & AssertJ per-subject upper-bound checks
  const chaiDifferentSubjects = [
    `import OpenAI from 'openai'`,
    `expect(relevanceScore).to.be.at.least(0.8)`,
    `expect(faithfulnessScore).to.be.at.most(1)`
  ].join('\n')
  assert.equal(scanAiApp(chaiDifferentSubjects).filter(i => i.rule === 'eval-without-baseline').length, 1)

  const javaDifferentSubjects = [
    `import com.openai.OpenAIClient;`,
    `assertThat(relevanceScore).isGreaterThanOrEqualTo(0.8);`,
    `assertThat(faithfulnessScore).isLessThanOrEqualTo(1);`
  ].join('\n')
  assert.equal(scanAiApp(javaDifferentSubjects).filter(i => i.rule === 'eval-without-baseline').length, 1)

  // Strict `>` requires >= 0.01 (tiny epsilon like > 0.0001 does not exempt <= 1)
  const tinyStrictFloor = [
    `import OpenAI from 'openai'`,
    `expect(score).toBeGreaterThan(0.0001)`,
    `expect(score).toBeLessThanOrEqual(1)`
  ].join('\n')
  assert.equal(scanAiApp(tinyStrictFloor).filter(i => i.rule === 'eval-without-baseline').length, 1)
})

test('QA P2 swallowed-error: empty catch around assertion fires critical while non-assertion empty catch fires warning', () => {
  const critHits = parsePlaywright(
    pw(`test('swallows assertion', async () => { const x = 1; try { expect(x).toBe(1) } catch {} })`),
    'swallow-crit.spec.ts'
  ).filter(i => i.rule === 'swallowed-error')
  assert.equal(critHits.length, 1)
  assert.equal(critHits[0].severity, 'critical')

  const warnHits = parsePlaywright(
    pw(`test('swallows goto', async ({ page }) => { try { await page.goto('/') } catch {} await expect(page.getByRole('main')).toBeVisible() })`),
    'swallow-warn.spec.ts'
  ).filter(i => i.rule === 'swallowed-error')
  assert.equal(warnHits.length, 1)
  assert.equal(warnHits[0].severity, 'warning')
})

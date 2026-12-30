import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { analyzeDirectory } from '../../src/analyzer.js'
import { cliRoot } from './helpers.js'

const bin = path.join(cliRoot, 'dist', 'index.js')
const run = (args: string[], cwd: string) => {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf-8', timeout: 60_000 })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test('inline suppressions work in Playwright TS, Karate .feature, and Selenium Java; --no-inline-ignore disables them', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-inline-'))
  try {
    await writeFile(path.join(dir, 'login.spec.ts'), [
      "import { test, expect } from '@playwright/test'",
      "test('waits and asserts', async ({ page }) => {",
      "  // testpulse-disable-next-line no-hard-wait -- animation settles in 100ms",
      "  await page.waitForTimeout(100)",
      "  // testpulse-disable-next-line no-css-selector",
      "  await page.locator('.btn-submit').click()",
      "  await expect(page.getByText('Done')).toBeVisible()",
      "})"
    ].join('\n'))

    await writeFile(path.join(dir, 'orders.feature'), [
      'Feature: Orders',
      '  Scenario: prints debug info',
      "    Given url 'https://api.example.com'",
      '    # testpulse-disable-next-line karate-print-in-test -- needed during staging rollout',
      '    * print response',
      '    When method get',
      '    Then status 200',
      '    And match response.id == "#notnull"'
    ].join('\n'))

    await writeFile(path.join(dir, 'CheckoutTest.java'), [
      'import org.junit.jupiter.api.Test;',
      'import org.openqa.selenium.WebDriver;',
      'public class CheckoutTest {',
      '  WebDriver driver;',
      '  @Test',
      '  public void submitsForm() throws Exception {',
      '    // testpulse-disable-next-line selenium-thread-sleep -- legacy widget',
      '    Thread.sleep(500);',
      '    org.junit.jupiter.api.Assertions.assertTrue(driver.getTitle().contains("OK"));',
      '  }',
      '}'
    ].join('\n'))

    const withInline = await analyzeDirectory(dir)
    assert.equal(withInline.inlineSuppressed, 4, `expected 4 inline suppressions, got ${withInline.inlineSuppressed}`)
    const remainingRules = withInline.results.flatMap(r => r.issues.map(i => i.rule))
    assert.ok(!remainingRules.includes('no-hard-wait'))
    assert.ok(!remainingRules.includes('no-css-selector'))
    assert.ok(!remainingRules.includes('karate-print-in-test'))
    assert.ok(!remainingRules.includes('selenium-thread-sleep'))

    const withoutInline = await analyzeDirectory(dir, { skipInlineIgnores: true })
    assert.equal(withoutInline.inlineSuppressed, 0)
    const allRules = withoutInline.results.flatMap(r => r.issues.map(i => i.rule))
    assert.ok(allRules.includes('no-hard-wait'))
    assert.ok(allRules.includes('no-css-selector'))
    assert.ok(allRules.includes('karate-print-in-test'))
    assert.ok(allRules.includes('selenium-thread-sleep'))

    // CLI flag --no-inline-ignore
    const cli = run([dir, '--no-inline-ignore', '--no-exit'], dir)
    assert.equal(cli.code, 0)
    assert.match(cli.out, /no-hard-wait/)
    assert.match(cli.out, /karate-print-in-test/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('inline suppressions enforce requireIgnoreReason when configured in .testpulse/config.json', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-inline-reason-'))
  try {
    await mkdir(path.join(dir, '.testpulse'), { recursive: true })
    await writeFile(path.join(dir, '.testpulse', 'config.json'), JSON.stringify({ requireIgnoreReason: true }))
    await writeFile(path.join(dir, 'a.spec.ts'), [
      "import { test, expect } from '@playwright/test'",
      "test('checks requireIgnoreReason', async ({ page }) => {",
      '  // testpulse-disable-next-line no-hard-wait -- legitimate animation wait',
      '  await page.waitForTimeout(100)',
      '  // testpulse-disable-next-line no-css-selector',
      "  await page.locator('.no-reason').click()",
      "  await expect(page.getByText('ok')).toBeVisible()",
      '})'
    ].join('\n'))

    const out = await analyzeDirectory(dir)
    assert.equal(out.inlineSuppressed, 1)
    assert.equal(out.inlineSuppressedMissingReason, 1)
    const rules = out.results[0].issues.map(i => i.rule)
    assert.ok(!rules.includes('no-hard-wait'), 'directive with reason should suppress')
    assert.ok(rules.includes('no-css-selector'), 'directive without reason must not suppress when requireIgnoreReason is true')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('baseline workflow: snapshot, non-blocking legacy debt, blocking new critical issue, and --prune', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-baseline-'))
  try {
    const e2e = path.join(dir, 'e2e')
    await mkdir(e2e, { recursive: true })
    const specFile = path.join(e2e, 'legacy.spec.ts')
    await writeFile(specFile, [
      "import { test } from '@playwright/test'",
      "test('legacy empty test', async ({ page }) => {",
      "  await page.goto('/home')",
      '})'
    ].join('\n'))

    // Without baseline: critical issue fails with exit 1
    assert.equal(run(['e2e'], dir).code, 1)

    // Record baseline
    const baseRes = run(['baseline', 'e2e'], dir)
    assert.equal(baseRes.code, 0, baseRes.err)
    const baselinePath = path.join(dir, '.testpulse', 'baseline.json')
    const baseJson = JSON.parse(await readFile(baselinePath, 'utf-8'))
    assert.equal(baseJson.version, 1)
    assert.ok(baseJson.count >= 1)
    assert.ok(typeof baseJson.createdAt === 'string')

    // Normal run with baseline: legacy debt does not fail CI
    const withBase = run(['e2e'], dir)
    assert.equal(withBase.code, 0, withBase.out + withBase.err)
    assert.match(withBase.out, /Baseline debt: 1 existing issue/)

    // --no-baseline restores strict failing gate
    assert.equal(run(['e2e', '--no-baseline'], dir).code, 1)

    // Add a NEW critical issue -> blocks CI (exit 1)
    const newSpec = path.join(e2e, 'new.spec.ts')
    await writeFile(newSpec, [
      "import { test } from '@playwright/test'",
      "test('brand new empty test', async ({ page }) => {",
      "  await page.goto('/new')",
      '})'
    ].join('\n'))
    const withNew = run(['e2e'], dir)
    assert.equal(withNew.code, 1)
    assert.match(withNew.out, /brand new empty test/)
    assert.match(withNew.out, /Critical issues \(new\): 1/)

    // Fix the legacy test -> full project-root run reports 1 fixed baseline issue, and --prune removes it without adding the new one
    await writeFile(specFile, [
      "import { test, expect } from '@playwright/test'",
      "test('legacy empty test', async ({ page }) => {",
      "  await page.goto('/home')",
      "  await expect(page.getByText('Home')).toBeVisible()",
      '})'
    ].join('\n'))
    const fixedRun = run(['.', '--no-exit'], dir)
    assert.match(fixedRun.out, /1 baseline issue\(s\) fixed/)

    const pruneRes = run(['baseline', 'e2e', '--prune'], dir)
    assert.equal(pruneRes.code, 0, pruneRes.err)
    assert.match(pruneRes.out, /removed 1 fixed/)
    const pruned = JSON.parse(await readFile(baselinePath, 'utf-8'))
    assert.equal(pruned.count, 0, '--prune must remove fixed entries and never add new ones')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('testpulse init detects Playwright + OpenAPI, creates config & optional baseline, prints GitHub Actions YAML', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-init-'))
  try {
    await mkdir(path.join(dir, 'tests'), { recursive: true })
    await writeFile(
      path.join(dir, 'tests', 'smoke.spec.ts'),
      "import { test } from '@playwright/test'\ntest('empty smoke test', async () => {})\n"
    )
    await writeFile(path.join(dir, 'openapi.yaml'), 'openapi: 3.0.3\npaths: {}\n')

    const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf-8')) as { version: string }
    const res = run(['init', '--baseline'], dir)
    assert.equal(res.code, 0, res.err)
    assert.match(res.out, /playwright/)
    assert.match(res.out, /openapi\.yaml/)
    assert.ok(res.out.includes(`testpulse-dev/testpulse@v${pkg.version}`), `expected @v${pkg.version} in:\n${res.out}`)
    assert.match(res.out, /path: tests/)
    assert.match(res.out, /openapi: openapi\.yaml/)

    const cfg = JSON.parse(await readFile(path.join(dir, '.testpulse', 'config.json'), 'utf-8'))
    assert.equal(typeof cfg.rules, 'object')
    const base = JSON.parse(await readFile(path.join(dir, '.testpulse', 'baseline.json'), 'utf-8'))
    assert.equal(base.count, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('strict util.parseArgs rejects unknown flags with exit code 2 instead of treating typos as paths', () => {
  const bad = run(['./e2e', '--not-a-real-flag'], cliRoot)
  assert.equal(bad.code, 2)
  assert.match(bad.err, /Invalid arguments/i)

  const badSec = run(['security-coverage', './e2e', '--openapi', 'a.yaml', '--bogus'], cliRoot)
  assert.equal(badSec.code, 2)
  assert.match(badSec.err, /Invalid arguments/i)
})

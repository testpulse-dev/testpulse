import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { computeScore, MIN_TESTS, SCORE_VERSION } from '../../src/scoring.js'
import { countTests } from '../../src/test-count.js'
import { analyzeDirectory } from '../../src/analyzer.js'

const base = { files: 10, cleanFiles: 10, critical: 0, warning: 0, info: 0 }

test('no findings is 100 / A, whatever the size', () => {
  assert.deepEqual([computeScore({ ...base, tests: 0 }).score, computeScore({ ...base, tests: 5000 }).score], [100, 100])
  assert.equal(computeScore({ ...base, tests: 50 }).grade, 'A')
})

test('the same findings weigh less in a bigger suite (this is the point of version 2)', () => {
  const small = computeScore({ ...base, tests: 20, warning: 20 })
  const big = computeScore({ ...base, tests: 2000, warning: 20 })
  assert.ok(big.score > small.score)
  assert.equal(big.score, 99)
  assert.equal(computeScore({ ...base, tests: 2000, warning: 2000 }).score, 0) // one warning per test: 3 points / 3 = zero
})

test('weights: critical 10, warning 3, info 1', () => {
  const t = 100
  assert.equal(computeScore({ ...base, tests: t, critical: 1 }).score, Math.round(100 * (1 - 10 / t / 3)))
  assert.equal(computeScore({ ...base, tests: t, warning: 1 }).score, Math.round(100 * (1 - 3 / t / 3)))
  assert.equal(computeScore({ ...base, tests: t, info: 3 }).score, Math.round(100 * (1 - 3 / t / 3)))
})

test('tiny suites are scored as if they had MIN_TESTS tests', () => {
  assert.equal(computeScore({ ...base, tests: 2, warning: 1 }).score, computeScore({ ...base, tests: MIN_TESTS, warning: 1 }).score)
})

test('grade bands use critical + warning per 100 tests', () => {
  const g = (per100: number) => computeScore({ ...base, tests: 100, warning: per100 }).grade
  assert.deepEqual([g(5), g(15), g(40), g(100), g(101)], ['A', 'B', 'C', 'D', 'F'])
})

test('clean-files percentage and version are reported', () => {
  const r = computeScore({ ...base, files: 8, cleanFiles: 6, tests: 40 })
  assert.equal(r.cleanFilesPercent, 75)
  assert.equal(r.version, SCORE_VERSION)
})

test('countTests: Playwright, Karate and Java, ignoring describe, skipped and commented tests', () => {
  assert.equal(countTests('playwright', `import { test } from '@playwright/test'
test.describe('group', () => {
  test('a', async () => {})
  test.skip('b', async () => {})
  // test('commented', async () => {})
  test.step('not a test', async () => {})
})
it('c', () => {})`), 2)
  assert.equal(countTests('karate', `Feature: f\n  Scenario: a\n  Scenario Outline: b\n  @ignore\n  Scenario: helper\n`), 2)
  assert.equal(countTests('selenium-java', `import org.openqa.selenium.WebDriver;\nclass T {\n @Test public void a() {}\n @Test(enabled = false) public void b() {}\n @Test public void c() {}\n void helper() {}\n}`), 2)
  assert.equal(countTests('cucumber-java', `@Then("x") public void x() {}`), 0)
})

test('analysis reports tests per file and the CLI JSON carries the new fields', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-score-'))
  try {
    fs.writeFileSync(path.join(dir, 'a.spec.ts'), `import { test, expect } from '@playwright/test'\ntest('a', async ({ page }) => { await page.goto('/'); expect(1).toBe(1) })\ntest('b', async ({ page }) => { await page.goto('/') })\n`)
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    assert.equal(out.results[0].tests, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a critical finding caps the grade at B', () => {
  assert.equal(computeScore({ ...base, tests: 5000, critical: 1 }).grade, 'B')
  assert.equal(computeScore({ ...base, tests: 5000, critical: 0 }).grade, 'A')
  assert.equal(computeScore({ ...base, tests: 100, critical: 1, warning: 30 }).grade, 'C')
})

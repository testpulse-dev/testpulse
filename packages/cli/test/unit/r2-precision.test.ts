import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { parse } from '@typescript-eslint/typescript-estree'
import { buildTsProjectIndex } from '../../src/parsers/ts-project.js'
import { parsePlaywright, parsePlaywrightDetailed } from '../../src/parsers/playwright.js'
import { broadStatusAssertion } from '../../src/rules/broad-status-assertion.js'
import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import { cliRoot } from './helpers.js'

const PW_HEAD = "import { test, expect } from '@playwright/test'\n"

async function withProject(
  files: Record<string, string>,
  fn: (dir: string, paths: string[]) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-r2-'))
  try {
    const absPaths: string[] = []
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel)
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, content, 'utf-8')
      absPaths.push(full)
    }
    await fn(dir, absPaths)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function runBroadStatusOnSource(source: string) {
  const ast = parse(source, { loc: true, range: true })
  const hits: ReturnType<typeof broadStatusAssertion> = []
  simpleTraverse(ast, {
    enter(node) {
      hits.push(...broadStatusAssertion(node))
    }
  })
  return hits
}

// ── Cross-file TS/JS Page Object & helper resolution ────────────────────────

test('ts-project: resolves direct and transitive Page Object assertions via this.<method>()', async () => {
  await withProject({
    'pages/LoginPage.ts': `
      import { expect, type Page } from '@playwright/test'
      export class LoginPage {
        constructor(private readonly page: Page) {}
        async open() { await this.page.goto('/login') }
        async checkDashboard() { await expect(this.page.getByRole('heading')).toBeVisible() }
        async loginAndCheck() {
          await this.open()
          await this.checkDashboard()
        }
      }
    `,
    'tests/login.spec.ts': `
      ${PW_HEAD}
      import { LoginPage } from '../pages/LoginPage.js'
      test('logs in and checks dashboard', async ({ page }) => {
        const lp = new LoginPage(page)
        await lp.loginAndCheck()
      })
    `
  }, async (dir, paths) => {
    const idx = await buildTsProjectIndex(paths)
    assert.equal(idx.asserts('LoginPage', 'open'), 'no')
    assert.equal(idx.asserts('LoginPage', 'checkDashboard'), 'yes')
    assert.equal(idx.asserts('LoginPage', 'loginAndCheck'), 'yes')

    const specPath = path.join(dir, 'tests/login.spec.ts')
    const specSrc = await readFile(specPath, 'utf-8')
    const issues = parsePlaywright(specSrc, specPath, idx).filter(i => i.rule === 'no-assertion')
    assert.deepEqual(issues, [])
  })
})

test('ts-project: catches no-op verifyX() Page Object helper while trusting external helpers', async () => {
  await withProject({
    'pages/DashboardPage.ts': `
      import type { Page } from '@playwright/test'
      export class DashboardPage {
        constructor(private readonly page: Page) {}
        async open() { await this.page.goto('/dashboard') }
        async verifyWelcome() {
          await this.page.locator('h1').textContent()
        }
      }
    `,
    'tests/dashboard.spec.ts': `
      ${PW_HEAD}
      import { DashboardPage } from '../pages/DashboardPage.js'
      test('no-op verifyWelcome is caught', async ({ page }) => {
        const dp = new DashboardPage(page)
        await dp.open()
        await dp.verifyWelcome()
      })
      test('external helper keeps name-based trust', async ({ externalPage }) => {
        await externalPage.verifyExternal()
      })
    `
  }, async (dir, paths) => {
    const idx = await buildTsProjectIndex(paths)
    assert.equal(idx.asserts('DashboardPage', 'verifyWelcome'), 'no')
    assert.equal(idx.asserts(null, 'verifyExternal'), 'unknown')

    const specPath = path.join(dir, 'tests/dashboard.spec.ts')
    const specSrc = await readFile(specPath, 'utf-8')
    const issues = parsePlaywright(specSrc, specPath, idx).filter(i => i.rule === 'no-assertion')
    assert.equal(issues.length, 1)
    assert.equal(issues[0].severity, 'warning')
    assert.match(issues[0].message, /dp\.verifyWelcome\(\)/)
  })
})

test('ts-project: diamond call graph resolves shared node across branches (per-path backtracking)', async () => {
  await withProject({
    'pages/DiamondPage.ts': `
      import { expect, type Page } from '@playwright/test'
      export class DiamondPage {
        constructor(private readonly page: Page) {}
        async step1() { await this.step2() }
        async step2() { await this.shared() }
        async altBranch() { await this.shared() }
        async shared() { await expect(this.page).toHaveURL(/ok/) }
        async entry() {
          await this.step1()
          await this.altBranch()
        }
      }
    `,
    'helpers/diamond.ts': `
      import { expect } from '@playwright/test'
      export async function dLeaf() { expect(1).toBe(1) }
      export async function bMid() { await dLeaf() }
      export async function cMid() { await dLeaf() }
      export async function aTop() {
        await bMid()
        await cMid()
      }
      // Deep path through left1 -> left2 -> sharedAssert exceeds maxDepth=2,
      // while right -> sharedAssert is within maxDepth=2: must still resolve 'yes' via right!
      export async function sharedAssert() { expect(1).toBe(1) }
      export async function left2() { await sharedAssert() }
      export async function left1() { await left2() }
      export async function right1() { await sharedAssert() }
      export async function diamondDepth() {
        await left1()
        await right1()
      }
    `
  }, async (_dir, paths) => {
    const idxDefault = await buildTsProjectIndex(paths)
    assert.equal(idxDefault.asserts('DiamondPage', 'entry'), 'yes')
    assert.equal(idxDefault.asserts(null, 'aTop'), 'yes')

    const idxShallow = await buildTsProjectIndex(paths, { maxDepth: 2 })
    // diamondDepth (depth 0) -> left1 (1) -> left2 (2 >= maxDepth, stops)
    // Backtracks and explores right1 (1) -> sharedAssert (2, directAssert = true) => 'yes'
    assert.equal(idxShallow.asserts(null, 'diamondDepth'), 'yes')
  })
})

test('ts-project: cycle protection terminates immediately without hanging', async () => {
  await withProject({
    'helpers/cycle.ts': `
      export async function cycleA() { await cycleB() }
      export async function cycleB() { await cycleA() }
      export class SelfLoop {
        async ping() { await this.pong() }
        async pong() { await this.ping() }
      }
    `
  }, async (_dir, paths) => {
    const idx = await buildTsProjectIndex(paths)
    assert.equal(idx.asserts(null, 'cycleA'), 'no')
    assert.equal(idx.asserts(null, 'cycleB'), 'no')
    assert.equal(idx.asserts('SelfLoop', 'ping'), 'no')
  })
})

test('ts-project: depth limit stops expansion at maxDepth', async () => {
  await withProject({
    'helpers/chain.ts': `
      import { expect } from '@playwright/test'
      export async function f0() { await f1() }
      export async function f1() { await f2() }
      export async function f2() { await f3() }
      export async function f3() { await f4() }
      export async function f4() { await f5() }
      export async function f5() { await f6() }
      export async function f6() { await f7() }
      export async function f7() { expect(true).toBe(true) }
    `
  }, async (_dir, paths) => {
    const idx6 = await buildTsProjectIndex(paths) // default maxDepth = 6
    assert.equal(idx6.asserts(null, 'f1'), 'yes') // f1 -> f2 -> f3 -> f4 -> f5 -> f6 -> f7 (6 hops)
    assert.equal(idx6.asserts(null, 'f0'), 'no')  // 7 hops exceeds maxDepth = 6

    const idx2 = await buildTsProjectIndex(paths, { maxDepth: 2 })
    assert.equal(idx2.asserts(null, 'f5'), 'yes') // 2 hops
    assert.equal(idx2.asserts(null, 'f4'), 'no')  // 3 hops exceeds maxDepth = 2
  })
})

test('ts-project: className === null mixed definitions tie-break to unknown, typed receiver resolves accurately', async () => {
  await withProject({
    'pages/TwoPages.ts': `
      import { expect, type Page } from '@playwright/test'
      export class AssertingPage {
        constructor(private readonly page: Page) {}
        async verify() { await expect(this.page.locator('h1')).toBeVisible() }
      }
      export class NoopPage {
        constructor(private readonly page: Page) {}
        async verify() { await this.page.locator('h1').textContent() }
      }
      export class AlsoAssertingPage {
        async confirm() { expect(1).toBe(1) }
      }
      export class SecondAssertingPage {
        async confirm() { expect(2).toBe(2) }
      }
      export class NonAssertingOne {
        async touch() { return 1 }
      }
      export class NonAssertingTwo {
        async touch() { return 2 }
      }
    `,
    'tests/mixed.spec.ts': `
      ${PW_HEAD}
      import { NoopPage } from '../pages/TwoPages.js'
      test('untyped fixture with mixed verify() stays unknown (no FP)', async ({ unknownPage }) => {
        await unknownPage.verify()
      })
      test('typed fixture with NoopPage.verify() is caught', async ({ noopPage }: { noopPage: NoopPage }) => {
        await noopPage.verify()
      })
    `
  }, async (dir, paths) => {
    const idx = await buildTsProjectIndex(paths)
    assert.equal(idx.asserts('AssertingPage', 'verify'), 'yes')
    assert.equal(idx.asserts('NoopPage', 'verify'), 'no')
    assert.equal(idx.asserts(null, 'verify'), 'unknown')
    assert.equal(idx.asserts(null, 'confirm'), 'yes')
    assert.equal(idx.asserts(null, 'touch'), 'no')

    const specPath = path.join(dir, 'tests/mixed.spec.ts')
    const specSrc = await readFile(specPath, 'utf-8')
    const issues = parsePlaywright(specSrc, specPath, idx).filter(i => i.rule === 'no-assertion')
    assert.equal(issues.length, 1)
    assert.match(issues[0].message, /noopPage\.verify\(\)/)
  })
})

test('ts-project: status-only-success checks assertsBody() on project helpers and object literals', async () => {
  await withProject({
    'helpers/api.ts': `
      import { expect, type APIResponse } from '@playwright/test'
      export const apiHelper = {
        async verifyStatusOnly(res: APIResponse) {
          expect(res.status()).toBe(201)
        },
        async verifyBodyFields(res: APIResponse) {
          expect(res.status()).toBe(201)
          const data = await res.json()
          expect(data.id).toBeDefined()
        }
      }
    `,
    'tests/api.spec.ts': `
      ${PW_HEAD}
      import { apiHelper } from '../helpers/api.js'
      test('flags helper that only verifies status', async ({ request }) => {
        const res = await request.post('/users', { data: { name: 'Alice' } })
        expect(res.status()).toBe(201)
        await apiHelper.verifyStatusOnly(res)
      })
      test('allows helper that verifies response body', async ({ request }) => {
        const res = await request.post('/users', { data: { name: 'Bob' } })
        expect(res.status()).toBe(201)
        await apiHelper.verifyBodyFields(res)
      })
      test('allows unknown external helper', async ({ request, ext }) => {
        const res = await request.post('/users', { data: { name: 'Eve' } })
        expect(res.status()).toBe(201)
        await ext.verifyExternalBody(res)
      })
    `
  }, async (dir, paths) => {
    const idx = await buildTsProjectIndex(paths)
    assert.equal(idx.asserts('apiHelper', 'verifyStatusOnly'), 'yes')
    assert.equal(idx.assertsBody('apiHelper', 'verifyStatusOnly'), 'no')
    assert.equal(idx.assertsBody('apiHelper', 'verifyBodyFields'), 'yes')
    assert.equal(idx.assertsBody(null, 'verifyExternalBody'), 'unknown')

    const specPath = path.join(dir, 'tests/api.spec.ts')
    const specSrc = await readFile(specPath, 'utf-8')
    const issues = parsePlaywright(specSrc, specPath, idx).filter(i => i.rule === 'status-only-success')
    assert.equal(issues.length, 1)
    assert.match(issues[0].message, /flags helper that only verifies status/)
  })
})

test('browser safety: rules and playwright.ts have zero runtime fs/path/ts-project imports', async () => {
  const filesToCheck = [
    'src/rules/no-assertion.ts',
    'src/rules/status-only-success.ts',
    'src/rules/broad-status-assertion.ts',
    'src/rules/overmocked-e2e.ts',
    'src/parsers/playwright-model.ts',
    'src/parsers/playwright.ts'
  ]
  for (const rel of filesToCheck) {
    const src = await readFile(path.join(cliRoot, rel), 'utf-8')
    assert.ok(!/\bfrom\s+['"](?:node:)?(?:fs|fs\/promises|path)['"]/.test(src), `${rel} must not import fs or path`)
    // Only type-only import of ts-project is allowed
    const runtimeTsProjectImport = src.split(/\r?\n/).some(line =>
      /from\s+['"]\.\/ts-project\.js['"]/.test(line) && !/^\s*import\s+type\b/.test(line)
    )
    assert.equal(runtimeTsProjectImport, false, `${rel} must not have a runtime import of ts-project.js`)
  }
})

// ── broad-status-assertion TP & TN ──────────────────────────────────────────

test('broad-status-assertion: true positives across Playwright, Chai, and Cypress', () => {
  const positives = [
    `expect(res.status()).toBeLessThan(500)`,
    `expect(res.status()).toBeLessThan(404)`,
    `expect(res.status()).toBeLessThanOrEqual(499)`,
    `expect(res.status()).toBeLessThanOrEqual(400)`,
    `expect(res.status).to.be.below(500)`,
    `expect(res.status).to.be.lessThan(405)`,
    `expect(res.status).to.be.lte(499)`,
    `cy.request('/users').its('status').should('be.lt', 500)`,
    `cy.request('/users').its('status').should('be.below', 405)`,
    `cy.request('/users').its('status').should('be.lte', 400)`,
    `expect([200, 201, 400, 404]).toContain(res.status())`,
    `expect(res.status()).toBeOneOf([200, 404])`,
    `expect(res.status).to.be.oneOf([200, 404])`,
    `cy.request('/users').its('status').should('be.oneOf', [200, 404])`,
    `expect([200, 404].includes(res.status())).toBe(true)`,
    `expect([200, 500].includes(res.status)).toBeTruthy()`,
    `expect(res.status() === 200 || res.status() === 404).toBe(true)`,
    `expect(res.status() < 500).toBe(true)`
  ]

  for (const stmt of positives) {
    const hits = runBroadStatusOnSource(stmt)
    assert.equal(hits.length, 1, `Expected broad-status-assertion on: ${stmt}`)
    assert.equal(hits[0].rule, 'broad-status-assertion')
    assert.equal(hits[0].severity, 'warning')
    assert.equal(hits[0].category, 'ai-slop')
  }
})

test('broad-status-assertion: true negatives / anti-FP invariants', () => {
  const negatives = [
    `expect([200, 201]).toContain(res.status())`,
    `expect([200, 204]).toContain(res.status())`,
    `expect([400, 422]).toContain(res.status())`,
    `expect([401, 403]).toContain(res.status())`,
    `expect([403, 404]).toContain(res.status())`,
    `expect(res.status()).toBeOneOf([200, 201, 204])`,
    `expect(res.status()).toBeOneOf([400, 422])`,
    `cy.request('/x').its('status').should('be.oneOf', [200, 201])`,
    `expect(res.status()).toBeLessThan(300)`,
    `expect(res.status()).toBeLessThan(400)`,
    `expect(res.status()).toBeLessThanOrEqual(299)`,
    `cy.request('/x').its('status').should('be.lt', 400)`,
    `expect(duration).toBeLessThan(500)`,
    `expect(elapsedMs).toBeLessThanOrEqual(1000)`,
    `expect([200, 400]).toContain(codeAmount)`,
    `expect(res.status()).not.toBeLessThan(500)`,
    `expect(res.status).to.not.be.below(500)`,
    `cy.request('/x').its('status').should('not.be.lt', 500)`,
    `cy.request('/x').its('status').should('not.be.oneOf', [200, 404])`,
    `expect(res.status() === 200 || res.status() === 201).toBe(true)`,
    `expect(res.status() === 400 || res.status() === 422).toBe(true)`,
    `expect(res.status() === 200 || res.status() === 404).not.toBe(true)`
  ]

  for (const stmt of negatives) {
    const hits = runBroadStatusOnSource(stmt)
    assert.equal(hits.length, 0, `Did NOT expect broad-status-assertion on: ${stmt}`)
  }
})

// ── overmocked-e2e TP & TN ──────────────────────────────────────────────────

test('overmocked-e2e: flags static sole-endpoint page.route/context.route mocks without verification or interaction', () => {
  const src = `${PW_HEAD}
test('static page.route mock with only goto + visible check', async ({ page }) => {
  await page.route('**/api/users', route => route.fulfill({ status: 200, json: [{ name: 'Alice' }] }))
  await page.goto('/users')
  await expect(page.getByText('Alice')).toBeVisible()
})
test('static context.route mock with omitted status', async ({ page, context }) => {
  await context.route('**/api/profile', route => route.fulfill({ json: { role: 'admin' } }))
  await page.goto('/profile')
  const heading = page.getByRole('heading')
  await expect(heading).toBeVisible()
})
`
  const issues = parsePlaywright(src, 'overmocked.spec.ts').filter(i => i.rule === 'overmocked-e2e')
  assert.equal(issues.length, 2)
  assert.equal(issues[0].severity, 'warning')
  assert.equal(issues[0].category, 'ai-slop')
})

test('overmocked-e2e: anti-FP guards exclude request verification, error simulation, interactive UI, dynamic routes, and multi-endpoint/PO tests', () => {
  const src = `${PW_HEAD}
test('verifies outgoing request payload in route handler', async ({ page }) => {
  await page.route('**/api/users', route => {
    expect(route.request().postDataJSON()).toEqual({ name: 'Alice' })
    return route.fulfill({ status: 200, json: { ok: true } })
  })
  await page.goto('/users')
  await expect(page.getByText('Alice')).toBeVisible()
})

test('verifies outgoing request via waitForRequest', async ({ page }) => {
  await page.route('**/api/users', route => route.fulfill({ status: 200, json: [] }))
  const reqPromise = page.waitForRequest('**/api/users')
  await page.goto('/users')
  await reqPromise
  await expect(page.getByText('Empty')).toBeVisible()
})

test('simulates 500 error state', async ({ page }) => {
  await page.route('**/api/users', route => route.fulfill({ status: 500, body: 'Server Error' }))
  await page.goto('/users')
  await expect(page.getByText('Something went wrong')).toBeVisible()
})

test('aborts network request to simulate offline', async ({ page }) => {
  await page.route('**/api/users', route => route.abort())
  await page.goto('/users')
  await expect(page.getByText('Offline')).toBeVisible()
})

test('exercises interactive UI form flow', async ({ page }) => {
  await page.route('**/api/users', route => route.fulfill({ status: 200, json: { id: 1 } }))
  await page.goto('/users/new')
  await page.fill('#name', 'Bob')
  await page.click('#submit')
  await expect(page.getByText('Saved')).toBeVisible()
})

test('uses dynamic conditional route handler', async ({ page }) => {
  await page.route('**/api/users', route => {
    if (route.request().method() === 'POST') return route.fulfill({ status: 201 })
    return route.continue()
  })
  await page.goto('/users')
  await expect(page.getByRole('list')).toBeVisible()
})

test('mocks multiple endpoints', async ({ page }) => {
  await page.route('**/api/users', route => route.fulfill({ json: [] }))
  await page.route('**/api/roles', route => route.fulfill({ json: [] }))
  await page.goto('/users')
  await expect(page.getByRole('heading')).toBeVisible()
})

test('makes a real API call alongside route mock', async ({ page, request }) => {
  await page.route('**/api/feature-flags', route => route.fulfill({ json: {} }))
  const res = await request.get('/api/users')
  expect(res.status()).toBe(200)
})

test('delegates UI flow to page object', async ({ page, loginPage }) => {
  await page.route('**/api/session', route => route.fulfill({ json: { user: 'a' } }))
  await page.goto('/')
  await loginPage.submit('a', 'b')
  await expect(page.getByText('Welcome')).toBeVisible()
})
`
  const detailed = parsePlaywrightDetailed(src, 'good-routes.spec.ts')
  const issues = detailed.issues.filter(i => i.rule === 'overmocked-e2e')
  assert.deepEqual(issues, [])
})

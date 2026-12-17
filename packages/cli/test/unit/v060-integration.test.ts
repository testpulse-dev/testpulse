import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import vm from 'vm'
import { analyzeDirectory } from '../../src/analyzer.js'
import { handleRpcMessage } from '../../src/mcp/server.js'
import { parseOpenApiContent } from '../../src/openapi.js'
import type { analyzeSourceForPlayground } from '../../src/playground-engine.js'
import { RULE_REGISTRY } from '../../src/rule-registry.js'
import { computeSecurityCoverage } from '../../src/security/coverage.js'
import { cliRoot, repoRoot } from './helpers.js'

const bin = path.join(cliRoot, 'dist', 'index.js')
const engineBundlePath = path.join(repoRoot, 'site', 'playground', 'engine.js')

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-v060-e2e-'))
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

function runCli(args: string[], cwd?: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, ANTHROPIC_API_KEY: '' },
    timeout: 60_000
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

const ORDERS_OPENAPI = `
openapi: 3.0.3
info:
  title: Orders API
  version: 1.0.0
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
security:
  - bearerAuth: []
paths:
  /orders:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [sku]
              properties:
                sku:
                  type: string
                  minLength: 1
      responses:
        '201': { description: Created }
        '401': { description: Unauthorized }
        '422': { description: Unprocessable }
  /orders/{orderId}:
    get:
      responses:
        '200': { description: OK }
        '401': { description: Unauthorized }
        '403': { description: Forbidden }
    delete:
      responses:
        '204': { description: Deleted }
        '401': { description: Unauthorized }
        '403': { description: Forbidden }
`

// ── R1: Vitest / Jest API + scanUnitTests toggle + OpenAPI coverage ───────────

test('R1 E2E: Vitest/Jest API tests (supertest, fetch, axios, ky) feed quality rules + security-coverage while plain unit tests obey scanUnitTests', async () => {
  await withTempProject({
    'tests/orders.api.test.ts': `
      import request from 'supertest'
      import { describe, it, expect } from 'vitest'

      describe('Orders API via supertest & fetch', () => {
        it('creates order with body check', async () => {
          await request(app)
            .post('/orders')
            .set('Authorization', 'Bearer token')
            .send({ sku: 'BOOK-1' })
            .expect(201)
            .expect({ id: '1', sku: 'BOOK-1' })
        })

        it('rejects unauthenticated creation', async () => {
          await request(app).post('/orders').send({ sku: 'BOOK-1' }).expect(401)
        })

        it('allows broad status range on fetch', async () => {
          const res = await fetch('/orders/10')
          expect(res.status).toBeLessThan(500)
        })
      })
    `,
    'tests/orders.jest.test.ts': `
      import axios from 'axios'
      import ky from 'ky'
      import { describe, it, expect } from '@jest/globals'

      const api = axios.create({ baseURL: '/api' })
      const k = ky.create({ prefixUrl: '/v1' })

      describe('Orders API via axios & ky', () => {
        it('rejects invalid input via axios', async () => {
          try {
            await api.post('/orders', { sku: '' })
          } catch (err: any) {
            expect(err.response?.status).toBe(422)
          }
        })

        it('rejects unauthenticated read via ky', async () => {
          const res = await k.get('/orders/42')
          expect(res.status).toBe(401)
        })

        it('blocks other user delete via axios', async () => {
          await expect(axios.delete('/orders/42')).rejects.toMatchObject({ response: { status: 403 } })
        })
      })
    `,
    'tests/math.test.ts': `
      import { describe, it, expect } from 'vitest'

      describe('pure unit helper', () => {
        it('has tautology', () => {
          expect(true).toBe(true)
        })
        it('checks object status field in unit test', () => {
          const model = { status: 200 }
          expect(model.status).toBe(200)
        })
      })
    `
  }, async dir => {
    const targets = parseOpenApiContent(ORDERS_OPENAPI, false)

    // Default: API files scanned, plain unit test skipped
    const defaultOut = await analyzeDirectory(dir)
    const defaultFiles = defaultOut.results.map(r => path.relative(dir, r.file).replace(/\\/g, '/')).sort()
    assert.deepEqual(defaultFiles, ['tests/orders.api.test.ts', 'tests/orders.jest.test.ts'])

    const apiRules = new Set(defaultOut.results.flatMap(r => r.issues.map(i => i.rule)))
    assert.ok(apiRules.has('broad-status-assertion'), 'broad-status-assertion must fire on Vitest fetch API test')

    const cov = computeSecurityCoverage(targets, defaultOut.endpoints)
    const postOrders = cov.rows.find(r => r.verb === 'POST' && r.path === '/orders')!
    const getOrder = cov.rows.find(r => r.verb === 'GET' && r.path === '/orders/:id')!
    const delOrder = cov.rows.find(r => r.verb === 'DELETE' && r.path === '/orders/:id')!
    assert.equal(postOrders.covered.happy, true)
    assert.equal(postOrders.covered.unauth, true)
    assert.equal(postOrders.covered['invalid-input'], true)
    assert.equal(getOrder.covered.unauth, true)
    assert.equal(delOrder.covered['cross-user'], true)
    assert.equal(cov.satisfiedChecks, 4)
    assert.equal(cov.applicableChecks, 8)
    assert.equal(cov.coveragePct, 50)

    // Opt-in: scanUnitTests: true includes pure Vitest unit tests
    await mkdir(path.join(dir, '.testpulse'), { recursive: true })
    await writeFile(path.join(dir, '.testpulse', 'config.json'), JSON.stringify({ scanUnitTests: true }))

    const unitOut = await analyzeDirectory(dir)
    const unitFiles = unitOut.results.map(r => path.relative(dir, r.file).replace(/\\/g, '/')).sort()
    assert.deepEqual(unitFiles, ['tests/math.test.ts', 'tests/orders.api.test.ts', 'tests/orders.jest.test.ts'])

    const mathResult = unitOut.results.find(r => r.file.endsWith('math.test.ts'))!
    const mathRules = new Set(mathResult.issues.map(i => i.rule))
    assert.ok(mathRules.has('tautological-assertion'))
    assert.ok(!mathRules.has('status-only-success'), 'unit mode must not report API-only status-only-success')
  })
})

// ── R1: Cypress end-to-end ──────────────────────────────────────────────────

test('R1 E2E: Cypress (*.cy.ts and cy.* in *.spec.ts) quality rules and security-coverage through analyzeDirectory', async () => {
  await withTempProject({
    'cypress/e2e/orders.cy.ts': `
      describe('Orders Cypress suite', () => {
        it('uses hard wait and alias wait', () => {
          cy.intercept('GET', '/orders').as('getOrders')
          cy.visit('/orders')
          cy.wait('@getOrders')
          cy.wait(1200)
          cy.get('h1').should('be.visible')
        })

        it('clicks without any assertion', () => {
          cy.visit('/orders')
          cy.get('button.submit').click()
        })

        it('disables failOnStatusCode without asserting', () => {
          cy.request({ method: 'GET', url: '/orders/1', failOnStatusCode: false })
        })

        it('checks only status on cy.request', () => {
          cy.request('GET', '/orders/1').its('status').should('eq', 200)
        })

        it('uses overly broad status assertion', () => {
          cy.request('/orders/2').its('status').should('be.lt', 500)
        })

        it('creates order with body assertion', () => {
          cy.request('POST', '/orders', { sku: 'A1' }).then((res) => {
            expect(res.status).to.eq(201)
            expect(res.body.sku).to.eq('A1')
          })
        })

        it('rejects unauthenticated order creation', () => {
          cy.request({ method: 'POST', url: '/orders', body: { sku: 'A1' }, failOnStatusCode: false })
            .its('status')
            .should('eq', 401)
        })

        it('rejects invalid payload with 422', () => {
          cy.request({ method: 'POST', url: '/orders', body: { sku: '' }, failOnStatusCode: false })
            .its('status')
            .should('eq', 422)
        })
      })
    `,
    'e2e/delete-order.spec.ts': `
      describe('Delete order via cy in .spec.ts', () => {
        it('forbids deleting another user order', () => {
          cy.request({ method: 'DELETE', url: '/orders/99', failOnStatusCode: false })
            .its('status')
            .should('eq', 403)
        })
      })
    `
  }, async dir => {
    const out = await analyzeDirectory(dir)
    assert.equal(out.results.length, 2)

    const cyResult = out.results.find(r => r.file.endsWith('orders.cy.ts'))!
    const hardWaits = cyResult.issues.filter(i => i.rule === 'no-hard-wait')
    assert.equal(hardWaits.length, 1, 'cy.wait("@getOrders") must be excluded while cy.wait(1200) is flagged')
    assert.match(hardWaits[0].message, /1200|wait/i)

    const rules = new Set(cyResult.issues.map(i => i.rule))
    assert.ok(rules.has('no-assertion'))
    assert.ok(rules.has('status-only-success'))
    assert.ok(rules.has('broad-status-assertion'))
    assert.equal(cyResult.issues.filter(i => i.rule === 'no-assertion').length, 2)

    const targets = parseOpenApiContent(ORDERS_OPENAPI, false)
    const cov = computeSecurityCoverage(targets, out.endpoints)
    const postOrders = cov.rows.find(r => r.verb === 'POST' && r.path === '/orders')!
    const delOrder = cov.rows.find(r => r.verb === 'DELETE' && r.path === '/orders/:id')!
    assert.equal(postOrders.covered.happy, true)
    assert.equal(postOrders.covered.unauth, true)
    assert.equal(postOrders.covered['invalid-input'], true)
    assert.equal(delOrder.covered['cross-user'], true)
  })
})

// ── R1: REST Assured Java end-to-end ────────────────────────────────────────

test('R1 E2E: REST Assured Java feeds security-coverage while Mockito BDDMockito.given is not misclassified', async () => {
  await withTempProject({
    'src/test/java/OrdersApiTest.java': `
      import io.restassured.RestAssured;
      import org.junit.jupiter.api.Test;
      import static io.restassured.RestAssured.given;

      class OrdersApiTest {
        @Test
        void createsOrder() {
          given()
            .header("Authorization", "Bearer " + token)
            .body("{\\"sku\\":\\"X\\"}")
          .when()
            .post("/orders")
          .then()
            .statusCode(201);
        }

        @Test
        void rejectsUnauthenticatedPost() {
          given().when().post("/orders").then().statusCode(401);
        }

        @Test
        void rejectsUnauthenticatedGet() {
          given().when().get("/orders/{id}", 5).then().statusCode(401);
        }

        @Test
        void forbidsCrossUserDelete() {
          given()
            .auth().oauth2(otherToken)
          .when()
            .delete("/orders/{id}", 5)
          .then()
            .statusCode(403);
        }
      }
    `,
    'src/test/java/OrderServiceTest.java': `
      import static org.mockito.BDDMockito.given;
      import org.junit.jupiter.api.Test;
      import static org.junit.jupiter.api.Assertions.assertEquals;

      class OrderServiceTest {
        @Test
        void returnsOrderFromRepo() {
          given(orderRepo.findById(1L)).willReturn(order);
          Order found = service.getOrder(1L);
          assertEquals(1L, found.getId());
        }
      }
    `
  }, async dir => {
    const out = await analyzeDirectory(dir)
    const scannedFiles = out.results.map(r => path.basename(r.file))
    assert.deepEqual(scannedFiles, ['OrdersApiTest.java'], 'Mockito BDDMockito.given unit test must not be scanned as REST Assured')
    assert.equal(out.results[0].tests, 4)

    const targets = parseOpenApiContent(ORDERS_OPENAPI, false)
    const cov = computeSecurityCoverage(targets, out.endpoints)
    const postOrders = cov.rows.find(r => r.verb === 'POST' && r.path === '/orders')!
    const getOrder = cov.rows.find(r => r.verb === 'GET' && r.path === '/orders/:id')!
    const delOrder = cov.rows.find(r => r.verb === 'DELETE' && r.path === '/orders/:id')!
    assert.equal(postOrders.covered.happy, true)
    assert.equal(postOrders.covered.unauth, true)
    assert.equal(getOrder.covered.unauth, true)
    assert.equal(delOrder.covered['cross-user'], true)
  })
})

// ── R2: Cross-file Playwright PO + broad-status-assertion + overmocked-e2e ──

test('R2 E2E: Playwright cross-file Page Object resolution works in directory scan, onlyFiles mode, and MCP analyze', async () => {
  await withTempProject({
    'pages/LoginPage.ts': `
      import { expect, type Page } from '@playwright/test'
      export class LoginPage {
        constructor(private readonly page: Page) {}
        async loginAndVerify() {
          await this.page.goto('/login')
          await expect(this.page.getByRole('heading')).toBeVisible()
        }
        async verifyBroken() {
          await this.page.locator('h1').textContent()
        }
      }
    `,
    'tests/login.spec.ts': `
      import { test, expect } from '@playwright/test'
      import { LoginPage } from '../pages/LoginPage.js'

      test('real page object assertion passes cleanly', async ({ page }) => {
        const lp = new LoginPage(page)
        await lp.loginAndVerify()
      })

      test('no-op verifyBroken helper is caught', async ({ page }) => {
        const lp = new LoginPage(page)
        await lp.verifyBroken()
      })

      test('flags broad status range check', async ({ request }) => {
        const res = await request.get('/api/users')
        expect(res.status()).toBeLessThan(500)
      })

      test('flags static sole-endpoint page.route mock', async ({ page }) => {
        await page.route('**/api/users', route => route.fulfill({ status: 200, json: [] }))
        await page.goto('/users')
        await expect(page.getByText('Users')).toBeVisible()
      })
    `
  }, async dir => {
    const specPath = path.join(dir, 'tests', 'login.spec.ts')

    const checkIssues = (issues: Array<{ rule: string; message: string; severity: string }>, label: string) => {
      const noAssert = issues.filter(i => i.rule === 'no-assertion')
      assert.equal(noAssert.length, 1, `${label}: expected exactly 1 no-assertion`)
      assert.equal(noAssert[0].severity, 'warning')
      assert.match(noAssert[0].message, /verifyBroken/)
      assert.ok(!/loginAndVerify/.test(noAssert[0].message), `${label}: loginAndVerify must pass cleanly`)

      assert.ok(issues.some(i => i.rule === 'broad-status-assertion'), `${label}: expected broad-status-assertion`)
      assert.ok(issues.some(i => i.rule === 'overmocked-e2e'), `${label}: expected overmocked-e2e`)
    }

    // 1. Full directory scan
    const dirOut = await analyzeDirectory(dir)
    assert.equal(dirOut.results.length, 1)
    checkIssues(dirOut.results[0].issues, 'directory')

    // 2. Single-file onlyFiles mode (MCP simulation)
    const onlyOut = await analyzeDirectory(dir, { onlyFiles: [specPath] })
    assert.equal(onlyOut.results.length, 1)
    checkIssues(onlyOut.results[0].issues, 'onlyFiles')

    // 3. MCP testpulse_analyze with explicit files array
    const mcpRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'testpulse_analyze',
        arguments: { files: ['tests/login.spec.ts'] }
      }
    }, { workspaceRoot: dir, toolTimeoutMs: 20_000 })

    assert.ok(mcpRes && !mcpRes.error)
    const text = (mcpRes.result as any).content[0].text as string
    const jsonMatch = /```json\r?\n([\s\S]+?)\r?\n```/.exec(text)
    assert.ok(jsonMatch, 'MCP response must contain JSON block')
    const parsed = JSON.parse(jsonMatch[1])
    checkIssues(parsed.findings, 'mcp')
  })
})

test('R2 E2E: RULE_REGISTRY and MCP testpulse_list_rules expose broad-status-assertion and overmocked-e2e accurately', async () => {
  assert.deepEqual(RULE_REGISTRY['broad-status-assertion'].frameworks, ['playwright', 'cypress', 'vitest', 'jest'])
  assert.deepEqual(RULE_REGISTRY['overmocked-e2e'].frameworks, ['playwright'])

  const listRulesFor = async (framework: string): Promise<string[]> => {
    const res = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'testpulse_list_rules',
        arguments: { framework }
      }
    }, { workspaceRoot: cliRoot, toolTimeoutMs: 10_000 })
    assert.ok(res && !res.error)
    const text = (res.result as any).content[0].text as string
    const jsonMatch = /```json\r?\n([\s\S]+?)\r?\n```/.exec(text)
    assert.ok(jsonMatch)
    const data = JSON.parse(jsonMatch[1]) as { rules: Array<{ id: string }> }
    return data.rules.map(r => r.id)
  }

  for (const fw of ['cypress', 'vitest', 'jest']) {
    const ids = await listRulesFor(fw)
    assert.ok(ids.includes('broad-status-assertion'), `expected broad-status-assertion for ${fw}`)
    assert.ok(!ids.includes('overmocked-e2e'), `overmocked-e2e must not list ${fw}`)
  }

  const pwIds = await listRulesFor('playwright')
  assert.ok(pwIds.includes('broad-status-assertion'))
  assert.ok(pwIds.includes('overmocked-e2e'))
})

// ── R3: CLI --format html / markdown, --output, exit codes, XSS, matrix ─────

test('R3 E2E: CLI analyze --format html & markdown, --output, exit codes, XSS escaping, and clean stdout', async () => {
  const xssPayload = `<script>alert("xss")</script>`
  const xssFilePart = process.platform === 'win32' ? 'evil-test' : 'evil-<img src=x onerror=alert(1)>'

  await withTempProject({
    [`e2e/${xssFilePart}.spec.ts`]: `
      import { test } from '@playwright/test'
      test('fails ${xssPayload}', async ({ page }) => {
        await page.goto('/home')
      })
    `
  }, async dir => {
    // 1. HTML to stdout: exit code 1 on critical, clean HTML stdout, XSS escaped, no external URLs
    const htmlRun = runCli([dir, '--format', 'html'])
    assert.equal(htmlRun.code, 1)
    assert.match(htmlRun.out, /^<!doctype html>/i)
    assert.match(htmlRun.out, /<\/html>\s*$/)
    assert.ok(!/https?:\/\//i.test(htmlRun.out), 'HTML report must have no external URLs')
    assert.ok(!htmlRun.out.includes(xssPayload), 'raw <script> payload must be escaped')
    assert.ok(htmlRun.out.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'))
    if (process.platform !== 'win32') {
      assert.ok(!htmlRun.out.includes('<img src=x'), 'raw filename XSS must be escaped')
      assert.ok(htmlRun.out.includes('&lt;img src=x onerror=alert(1)&gt;'))
    }

    // 2. --no-exit overrides exit code 1 -> 0
    const noExitRun = runCli([dir, '--format', 'html', '--no-exit'])
    assert.equal(noExitRun.code, 0)
    assert.match(noExitRun.out, /^<!doctype html>/i)

    // 3. Markdown to stdout: pure CommonMark, zero raw HTML tags
    const mdRun = runCli([dir, '--format', 'markdown', '--no-exit'])
    assert.equal(mdRun.code, 0)
    assert.ok(mdRun.out.includes('## Testpulse Report'))
    assert.ok(!/<[a-z!/][^>]*>/i.test(mdRun.out), 'Markdown output must contain zero raw HTML tags')

    // 4. --output writes file and keeps stdout free of HTML/Markdown report body
    const outDir = path.join(dir, 'reports')
    await mkdir(outDir, { recursive: true })
    const htmlFile = path.join(outDir, 'report.html')
    const mdFile = path.join(outDir, 'report.md')

    const htmlOutRun = runCli([dir, '--format', 'html', '--output', htmlFile, '--no-exit'])
    assert.equal(htmlOutRun.code, 0)
    assert.ok(!htmlOutRun.out.includes('<!doctype html>'))
    const writtenHtml = await readFile(htmlFile, 'utf-8')
    assert.match(writtenHtml, /^<!doctype html>/i)
    assert.ok(!writtenHtml.includes(xssPayload))

    const mdOutRun = runCli([dir, '--format', 'markdown', '--output', mdFile, '--no-exit'])
    assert.equal(mdOutRun.code, 0)
    const writtenMd = await readFile(mdFile, 'utf-8')
    assert.ok(writtenMd.includes('## Testpulse Report'))
    assert.ok(!/<[a-z!/][^>]*>/i.test(writtenMd))

    // 5. Invalid --format returns exit code 2
    const badFormat = runCli([dir, '--format', 'pdf'])
    assert.equal(badFormat.code, 2)
    assert.match(badFormat.err, /--format/)
  })

  // 6. Clean suite exits 0 with 100/100 Grade A
  await withTempProject({
    'e2e/clean.spec.ts': `
      import { test, expect } from '@playwright/test'
      test('checks title', async ({ page }) => {
        await page.goto('/')
        await expect(page.getByRole('heading')).toBeVisible()
      })
    `
  }, async cleanDir => {
    const cleanHtml = runCli([cleanDir, '--format', 'html'])
    assert.equal(cleanHtml.code, 0)
    assert.ok(cleanHtml.out.includes('100/100'))
    assert.ok(cleanHtml.out.includes('Grade A'))

    const cleanMd = runCli([cleanDir, '--format', 'markdown'])
    assert.equal(cleanMd.code, 0)
    assert.ok(cleanMd.out.includes('100/100 (Grade A)'))
    assert.ok(!/<[a-z!/][^>]*>/i.test(cleanMd.out))
  })
})

test('R3 E2E: CLI security-coverage --format html & markdown, --output, exit codes, and OpenAPI matrix', async () => {
  await withTempProject({
    'openapi.yaml': ORDERS_OPENAPI,
    'tests/orders.api.test.ts': `
      import request from 'supertest'
      import { it } from 'vitest'
      it('creates order', async () => {
        await request(app).post('/orders').send({ sku: 'A' }).expect(201).expect({ id: '1' })
      })
    `
  }, async dir => {
    const spec = path.join(dir, 'openapi.yaml')
    const testsDir = path.join(dir, 'tests')

    const htmlRun = runCli(['security-coverage', testsDir, '--openapi', spec, '--format', 'html'])
    assert.equal(htmlRun.code, 0)
    assert.match(htmlRun.out, /^<!doctype html>/i)
    assert.ok(!/https?:\/\//i.test(htmlRun.out))
    assert.ok(htmlRun.out.includes('POST /orders'))
    assert.ok(htmlRun.out.includes('cell-fail'))

    const failRun = runCli(['security-coverage', testsDir, '--openapi', spec, '--format', 'html', '--fail-on', 'critical'])
    assert.equal(failRun.code, 1)
    assert.match(failRun.out, /^<!doctype html>/i)

    const mdRun = runCli(['security-coverage', testsDir, '--openapi', spec, '--format', 'markdown'])
    assert.equal(mdRun.code, 0)
    assert.ok(mdRun.out.includes('| Endpoint | Auth | 401 | 403 | BOLA | INPUT |'))
    assert.ok(mdRun.out.includes('| `POST /orders` |'))
    assert.ok(!/<[a-z!/][^>]*>/i.test(mdRun.out))

    const outHtml = path.join(dir, 'sec.html')
    const outFileRun = runCli(['security-coverage', testsDir, '--openapi', spec, '--format', 'html', '--output', outHtml])
    assert.equal(outFileRun.code, 0)
    assert.match(await readFile(outHtml, 'utf-8'), /^<!doctype html>/i)

    const badFormat = runCli(['security-coverage', testsDir, '--openapi', spec, '--format', 'xml'])
    assert.equal(badFormat.code, 2)
    assert.match(badFormat.err, /--format/)
  })
})

// ── R4: Playground engine.js bundle in isolated node:vm ─────────────────────

function loadPlaygroundEngineInVm(): { analyzeSourceForPlayground: typeof analyzeSourceForPlayground } {
  assert.ok(existsSync(engineBundlePath), 'site/playground/engine.js must exist')
  const raw = readFileSync(engineBundlePath, 'utf-8')
  const transformed = raw.replace(/export\s*\{([^}]+)\}\s*;?\s*$/, (_m, inner: string) => {
    const entries = inner.split(',').map(part => {
      const alias = part.trim().match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/)
      return alias ? `${alias[2]}:${alias[1]}` : `${part.trim()}:${part.trim()}`
    })
    return `globalThis.__playgroundExports={${entries.join(',')}};`
  })
  assert.notEqual(transformed, raw, 'expected ESM export clause at end of engine.js')

  const sandbox: Record<string, unknown> = {
    require: undefined,
    fs: undefined,
    path: undefined,
    process: undefined,
    Buffer: undefined,
    eval: undefined,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} }
  }
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } })
  vm.runInContext(transformed, ctx, { filename: 'site/playground/engine.js' })
  const exported = sandbox.__playgroundExports as { analyzeSourceForPlayground?: typeof analyzeSourceForPlayground } | undefined
  assert.ok(exported && typeof exported.analyzeSourceForPlayground === 'function')
  return { analyzeSourceForPlayground: exported.analyzeSourceForPlayground }
}

test('R4 E2E: built site/playground/engine.js flags broad-status-assertion and overmocked-e2e in node:vm and gives 100/A for clean code', () => {
  const { analyzeSourceForPlayground: runInVm } = loadPlaygroundEngineInVm()

  const badPlaywright = `
    import { test, expect } from '@playwright/test'
    test('broad status range', async ({ request }) => {
      const res = await request.get('/api/users')
      expect(res.status()).toBeLessThan(500)
    })
    test('static sole route mock', async ({ page }) => {
      await page.route('**/api/users', route => route.fulfill({ status: 200, json: [{ name: 'Ada' }] }))
      await page.goto('/users')
      await expect(page.getByText('Ada')).toBeVisible()
    })
  `
  const badRes = runInVm(badPlaywright, { framework: 'playwright' })
  assert.equal(badRes.framework, 'playwright')
  assert.equal(badRes.parseError, undefined)
  const rules = new Set(badRes.issues.map(i => i.rule))
  assert.ok(rules.has('broad-status-assertion'), `expected broad-status-assertion, got ${[...rules].join(', ')}`)
  assert.ok(rules.has('overmocked-e2e'), `expected overmocked-e2e, got ${[...rules].join(', ')}`)
  assert.ok(badRes.score < 100)

  const cleanPlaywright = `
    import { test, expect } from '@playwright/test'
    test('creates user and checks 401', async ({ request }) => {
      const created = await request.post('/api/users', { data: { name: 'Ada' } })
      expect(created.status()).toBe(201)
      const body = await created.json()
      expect(body.name).toBe('Ada')
      const anon = await request.get('/api/users')
      expect(anon.status()).toBe(401)
    })
  `
  const cleanRes = runInVm(cleanPlaywright, { framework: 'playwright' })
  assert.equal(cleanRes.framework, 'playwright')
  assert.equal(cleanRes.counts.total, 0)
  assert.equal(cleanRes.score, 100)
  assert.equal(cleanRes.grade, 'A')
})

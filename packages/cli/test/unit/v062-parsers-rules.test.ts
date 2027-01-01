import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import {
  countTestsInAst,
  createVarScopeTracker,
  extractMemberPropName,
  isDescribeBlockCall,
  isSkippedDescribeCall,
  traverseActiveAst,
  walkActiveTests,
  walkValueIdentifiers,
} from '../../src/parsers/ts-ast-utils.js'
import { createVarScopeTracker as createVarScopeTrackerDirect } from '../../src/parsers/ts-var-scope.js'
import { extractPlaywrightEndpoints } from '../../src/parsers/playwright-api.js'
import { countPlaywrightTests, extractTestCases } from '../../src/parsers/playwright-model.js'
import { parsePlaywright, parsePlaywrightDetailed } from '../../src/parsers/playwright.js'
import { extractVitestEndpoints, hasHttpApiCall, parseVitestApi } from '../../src/parsers/vitest-api.js'
import { countCypressTests, extractCypressEndpoints, looksLikeCypress, parseCypressDetailed } from '../../src/parsers/cypress.js'
import { noAssertion } from '../../src/rules/no-assertion.js'
import { playwrightConditionalInTest } from '../../src/rules/playwright-conditional-in-test.js'
import { commentedOutAssertion } from '../../src/rules/commented-out-assertion.js'
import { scanAiApp } from '../../src/rules/ai-app.js'

const parseTs = (src: string): TSESTree.Program => parse(src, { loc: true, range: true })

const firstStmtExpr = (src: string): TSESTree.Node => {
  const ast = parseTs(src)
  const stmt = ast.body[0]
  assert.equal(stmt.type, 'ExpressionStatement')
  return stmt.expression
}

// ── 1. Shared Active-Suite & AST Helpers (ts-ast-utils.ts) ──────────────────

test('WS3B #1: isSkippedDescribeCall and isDescribeBlockCall classify describe variants accurately', () => {
  const skippedForms = [
    "xdescribe('s', () => {})",
    "xcontext('s', () => {})",
    "describe.skip('s', () => {})",
    "describe.fixme('s', () => {})",
    "describe.todo('s')",
    "context.skip('s', () => {})",
    "context.todo('s')",
    "describe.skip.each([1, 2])('s %i', () => {})",
    "test.describe.skip('s', () => {})",
    "test.describe.fixme('s', () => {})",
    "it.describe.skip('s', () => {})",
    "test.describe.serial.skip('s', () => {})",
    "test.describe.parallel.skip('s', () => {})",
  ]
  for (const code of skippedForms) {
    const node = firstStmtExpr(code) as TSESTree.CallExpression
    assert.equal(isSkippedDescribeCall(node), true, `expected skipped describe: ${code}`)
    assert.equal(isDescribeBlockCall(node), false, `skipped describe must not be active: ${code}`)
  }

  const activeForms = [
    "describe('s', () => {})",
    "context('s', () => {})",
    "describe.only('s', () => {})",
    "describe.concurrent('s', () => {})",
    "describe.sequential('s', () => {})",
    "describe.each([1, 2])('s %i', () => {})",
    "describe.concurrent.each([1])('s %i', () => {})",
    "test.describe('s', () => {})",
    "test.describe.serial('s', () => {})",
    "test.describe.parallel('s', () => {})",
    "test.describe.only('s', () => {})",
    "it.describe('s', () => {})",
  ]
  for (const code of activeForms) {
    const node = firstStmtExpr(code) as TSESTree.CallExpression
    assert.equal(isSkippedDescribeCall(node), false, `expected active describe: ${code}`)
    assert.equal(isDescribeBlockCall(node), true, `expected isDescribeBlockCall: ${code}`)
  }
})

test('WS3B #1: walkActiveTests and countTestsInAst prune skipped describe subtrees and skipped tests', () => {
  const src = `
    describe('active', () => {
      it('a1', () => {})
      it.skip('s1', () => {})
      describe.skip('nested skipped', () => {
        it('never1', () => {})
        describe('deeply nested inside skipped', () => {
          it('never2', () => {})
        })
      })
      describe.skip.each([1, 2])('skipped each %i', () => {
        it('never3', () => {})
      })
    })
    xdescribe('xdesc', () => { it('never4', () => {}) })
    xcontext('xctx', () => { specify('never5', () => {}) })
    context.skip('cskip', () => { it('never6', () => {}) })
    test.describe.skip('pw skip', () => { test('never7', () => {}) })
    test.describe.serial.skip('pw serial skip', () => { test('never8', () => {}) })
    test.describe.parallel.skip('pw parallel skip', () => { test('never9', () => {}) })
    test.describe('pw active', () => {
      test('a2', () => {})
      specify('a3', () => {})
    })
  `
  const ast = parseTs(src)
  const visitedWithSpecify: string[] = []
  walkActiveTests(ast, { includeSpecify: true }, call => {
    const arg0 = call.arguments[0]
    visitedWithSpecify.push(arg0?.type === 'Literal' ? String(arg0.value) : '?')
  })
  assert.deepEqual(visitedWithSpecify, ['a1', 'a2', 'a3'])
  assert.equal(countTestsInAst(ast, { includeSpecify: true }), 3)
  assert.equal(countTestsInAst(ast, { includeSpecify: false }), 2)
})

test('WS3B #1/#2: createVarScopeTracker resolves destructured & aliased status variables without leaking payload status', () => {
  const src = `
    async function run() {
      const { status } = await fetch('/a')
      expect(status).toBe(401)

      const res = await fetch('/b')
      const { status: code } = await res
      expect(code).toBe(403)

      const res2 = await fetch('/c')
      const alias = res2.status
      expect(alias).toBe(422)

      const res3 = await fetch('/d')
      const { status: bodyStatus } = await res3.json()
      expect(bodyStatus).toBe(401)
    }
  `
  const ast = parseTs(src)
  const fnBody = (ast.body[0] as TSESTree.FunctionDeclaration).body
  const tracker = createVarScopeTracker(fnBody)
  const fetchCalls: TSESTree.CallExpression[] = []
  const stmts = fnBody.body
  for (const s of stmts) {
    if (s.type === 'VariableDeclaration') {
      const init = s.declarations[0]?.init
      if (init?.type === 'AwaitExpression' && init.argument.type === 'CallExpression' && init.argument.callee.type === 'Identifier' && init.argument.callee.name === 'fetch') {
        fetchCalls.push(init.argument)
      }
    }
  }
  assert.equal(fetchCalls.length, 4)
  assert.deepEqual(tracker.resolveStatusVars(fetchCalls[0]).map(v => [v.varName, v.kind]), [['status', 'status']])
  assert.deepEqual(tracker.resolveStatusVars(fetchCalls[1]).map(v => [v.varName, v.kind]), [['code', 'status']])
  assert.deepEqual(tracker.resolveStatusVars(fetchCalls[2]).map(v => [v.varName, v.kind]), [['alias', 'status']])
  assert.deepEqual(tracker.resolveStatusVars(fetchCalls[3]), [], 'res3.json() destructuring must NOT bind HTTP status')
})

// ── 2. Shared HTTP Status Matcher & Per-Call Auth Context Isolation ─────────

test('WS3B #2: unified ok matchers, payload res.data.ok guard, destructured/aliased status across Playwright and Vitest', () => {
  const vitestSrc = `
    import axios from 'axios'
    import { it, expect } from 'vitest'

    it('destructured status directly from fetch', async () => {
      const { status } = await fetch('/api/orders/1')
      expect(status).toBe(401)
    })

    it('destructured renamed status from awaited res', async () => {
      const res = await fetch('/api/orders/2')
      const { status: code } = await res
      expect(code).toBe(403)
    })

    it('aliased status variable', async () => {
      const res = await fetch('/api/orders/3', { method: 'POST' })
      const status = res.status
      expect(status).toEqual(422)
    })

    it('ok with toEqual and toStrictEqual', async () => {
      const r1 = await fetch('/api/ok1')
      expect(r1.ok).toEqual(true)
      const r2 = await fetch('/api/ok2')
      expect(r2.ok).toStrictEqual(true)
    })

    it('axios res.data.ok does NOT set HTTP status 200 or status-only success', async () => {
      const res = await axios.get('/api/payload-ok')
      expect(res.data.ok).toBe(true)
    })

    it('destructured body status from res.json() does NOT set HTTP status', async () => {
      const res = await fetch('/api/payload-status')
      const { status } = await res.json()
      expect(status).toBe(401)
    })
  `
  const vEps = extractVitestEndpoints(vitestSrc, 'status.api.test.ts')
  assert.deepEqual(
    vEps.map(e => [e.path, e.status, e.kinds]),
    [
      ['/api/orders/1', 401, ['unauth']],
      ['/api/orders/2', 403, ['forbidden']],
      ['/api/orders/3', 422, ['invalid-input']],
      ['/api/ok1', 200, ['happy']],
      ['/api/ok2', 200, ['happy']],
      ['/api/payload-ok', null, ['happy']],
      ['/api/payload-status', null, ['happy']],
    ]
  )

  // res.data.ok must NOT trigger status-only-success in parseVitestApi (since it asserts payload, not HTTP status!)
  const axiosPayloadOkOnly = `
    import axios from 'axios'
    import { it, expect } from 'vitest'
    it('checks data ok payload', async () => {
      const res = await axios.get('/api/health-check-item')
      expect(res.data.ok).toBe(true)
    })
  `
  const parsedAxiosOk = parseVitestApi(axiosPayloadOkOnly, 'axios-ok.api.test.ts', 'api')
  assert.deepEqual(
    parsedAxiosOk.issues.filter(i => i.rule === 'status-only-success'),
    [],
    'expect(res.data.ok).toBe(true) must NOT set hasSuccessStatusAssertion or trigger status-only-success'
  )

  const pwSrc = `
    import { test, expect } from '@playwright/test'

    test('aliased res.status()', async ({ request }) => {
      const res = await request.get('/api/orders/1')
      const status = res.status()
      expect(status).toBe(401)
    })

    test('aliased renamed code = res.status()', async ({ request }) => {
      const res = await request.post('/api/orders')
      const code = res.status()
      expect([400, 422]).toContain(code)
    })

    test('res.ok() with toStrictEqual(true)', async ({ request }) => {
      const res = await request.get('/api/ok')
      expect(res.ok()).toStrictEqual(true)
    })

    test('payload res.data.ok ignored', async ({ request }) => {
      const res = await request.get('/api/payload')
      const body = await res.json()
      expect(body.ok).toBe(true)
    })
  `
  const pwEps = extractPlaywrightEndpoints(pwSrc, 'status.spec.ts')
  assert.deepEqual(
    pwEps.map(e => [e.path, e.status, e.kinds]),
    [
      ['/api/orders/1', 401, ['unauth']],
      ['/api/orders', 400, ['invalid-input']],
      ['/api/ok', 200, ['happy']],
      ['/api/payload', null, ['happy']],
    ]
  )
})

test('WS3B #2: per-call auth context isolation prevents Call #1 Authorization from leaking into Call #2 unauth 403 while preserving setup-var auth', () => {
  const pwMultiSrc = `
    import { test, expect } from '@playwright/test'

    test('rejects unauthenticated access to created order', async ({ request }) => {
      const adminHeaders = { Authorization: 'Bearer admin-token' }
      const created = await request.post('/api/orders', {
        headers: adminHeaders,
        data: { sku: 'BOOK' }
      })
      expect(created.status()).toBe(201)
      const { id } = await created.json()

      const anonRes = await request.get(\`/api/orders/\${id}\`)
      expect(anonRes.status()).toBe(403)
    })

    test('other user cannot read created order (BOLA 404 with setup variable)', async ({ request }) => {
      const created = await request.post('/api/orders', {
        headers: { Authorization: 'Bearer userA-token' },
        data: { sku: 'BOOK' }
      })
      expect(created.status()).toBe(201)
      const { id } = await created.json()

      const userBHeaders = { Authorization: 'Bearer userB-token' }
      const otherRes = await request.get(\`/api/orders/\${id}\`, { headers: userBHeaders })
      expect(otherRes.status()).toBe(404)
    })
  `
  const pwEps = extractPlaywrightEndpoints(pwMultiSrc, 'multi-auth.spec.ts')
  assert.deepEqual(
    pwEps.map(e => [e.verb, e.path, e.status, e.kinds]),
    [
      ['POST', '/api/orders', 201, ['happy']],
      ['GET', '/api/orders/:id', 403, ['unauth']],
      ['POST', '/api/orders', 201, ['happy']],
      ['GET', '/api/orders/:id', 404, ['cross-user']],
    ]
  )

  const vitestMultiSrc = `
    import request from 'supertest'
    import { it, expect } from 'vitest'

    it('rejects unauthenticated access after authenticated setup', async () => {
      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', 'Bearer admin-token')
        .send({ sku: 'BOOK' })
        .expect(201)

      await request(app)
        .get(\`/api/orders/\${created.body.id}\`)
        .expect(403)
    })
  `
  const vEps = extractVitestEndpoints(vitestMultiSrc, 'multi-auth.api.test.ts')
  assert.deepEqual(
    vEps.map(e => [e.verb, e.path, e.status, e.kinds]),
    [
      ['POST', '/api/orders', 201, ['happy']],
      ['GET', '/api/orders/:id', 403, ['unauth']],
    ]
  )
})

// ── 3. Vitest/Jest Idiomatic HTTP & Monolith Split ──────────────────────────

test('WS3B #3: Vitest/Jest supports request(app) alias, beforeAll AssignmentExpression, request.agent(app), full-URL baseURL stripping, and .del()', () => {
  // 1. const api = request(app)
  const reqAliasSrc = `
    import request from 'supertest'
    import { it } from 'vitest'
    const api = request(app)
    it('gets orders via aliased supertest client', async () => {
      await api.get('/api/orders').expect(200)
    })
    it('deletes order via .del()', async () => {
      await api.del('/api/orders/42').expect(204)
    })
  `
  assert.equal(hasHttpApiCall(reqAliasSrc), true)
  const aliasEps = extractVitestEndpoints(reqAliasSrc, 'alias.api.test.ts')
  assert.deepEqual(
    aliasEps.map(e => [e.verb, e.path, e.status]),
    [
      ['GET', '/api/orders', 200],
      ['DELETE', '/api/orders/42', 204],
    ]
  )
  const aliasParsed = parseVitestApi(reqAliasSrc, 'alias.api.test.ts', 'api')
  assert.deepEqual(
    aliasParsed.issues.filter(i => i.rule === 'no-assertion'),
    [],
    'api.get(...).expect(200) must satisfy no-assertion'
  )

  // 2. request.agent(app) in hasHttpApiCall
  assert.equal(
    hasHttpApiCall(`import request from 'supertest'\nlet agent\nbeforeAll(() => { agent = request.agent(app) })`),
    true,
    'request.agent(app) must be detected by hasHttpApiCall'
  )

  // 3. AssignmentExpression inside beforeAll/beforeEach + full URL baseURL / prefixUrl path stripping
  const beforeAllSrc = `
    import axios from 'axios'
    import ky from 'ky'
    import request from 'supertest'
    import { beforeAll, beforeEach, it, expect } from 'vitest'

    let client
    let kyClient
    let agent
    let api

    beforeAll(() => {
      client = axios.create({ baseURL: 'http://localhost:3000/api/v1' })
      agent = request.agent(app)
      api = request(app)
    })

    beforeEach(() => {
      kyClient = ky.create({ prefixUrl: 'https://staging.example.com/v2/' })
    })

    it('calls axios client with stripped scheme+host baseURL', async () => {
      const res = await client.get('/orders')
      expect(res.status).toBe(200)
    })

    it('calls ky client with stripped scheme+host prefixUrl', async () => {
      const res = await kyClient.post('/items', { json: { name: 'x' } })
      expect(res.status).toBe(201)
    })

    it('calls beforeAll supertest agent', async () => {
      await agent.get('/orders').expect(401)
    })

    it('calls beforeAll supertest api with .del()', async () => {
      await api.del('/orders/7').expect(403)
    })
  `
  assert.equal(hasHttpApiCall(beforeAllSrc), true)
  const eps = extractVitestEndpoints(beforeAllSrc, 'beforeall.api.test.ts')
  assert.deepEqual(
    eps.map(e => [e.verb, e.path, e.status, e.kinds]),
    [
      ['GET', '/api/v1/orders', 200, ['happy']],
      ['POST', '/v2/items', 201, ['happy']],
      ['GET', '/orders', 401, ['unauth']],
      ['DELETE', '/orders/7', 403, ['forbidden']],
    ]
  )

  // 4. xdescribe / describe.skip / describe.todo skipped cleanly
  const skippedSuiteSrc = `
    import { describe, it } from 'vitest'
    xdescribe('disabled xdescribe', () => {
      it('empty skipped', async () => { await fetch('/ignored-1') })
    })
    describe.skip('disabled skip', () => {
      it('empty skipped 2', async () => { await fetch('/ignored-2') })
    })
    describe.todo('todo suite')
    describe('active', () => {
      it('active test', async () => {
        const res = await fetch('/active')
        expect(res.status).toBe(200)
      })
    })
  `
  const vOut = parseVitestApi(skippedSuiteSrc, 'skipped-suites.api.test.ts', 'api')
  assert.equal(vOut.testCount, 1)
  assert.deepEqual(vOut.endpoints.map(e => e.path), ['/active'])
  assert.deepEqual(vOut.issues.filter(i => i.rule === 'no-assertion'), [])
})

// ── 4. Playwright Active Suites & describe.concurrent ───────────────────────

test('WS3B #4: Playwright prunes test.describe.skip/fixme and accepts describe.concurrent in literal bindings', () => {
  const skippedPw = `
    import { test, expect } from '@playwright/test'
    test.describe.skip('skipped suite', () => {
      test('skipped empty', async ({ request }) => {
        const res = await request.get('/skipped-1')
        expect(res.status()).toBe(401)
      })
    })
    test.describe.fixme('fixme suite', () => {
      test('fixme empty', async ({ page }) => {
        await page.goto('/skipped-2')
      })
    })
    test.describe('active suite', () => {
      test('active test', async ({ request }) => {
        const res = await request.get('/active')
        expect(res.status()).toBe(200)
        expect(await res.json()).toEqual({ ok: true })
      })
    })
  `
  const out = parsePlaywrightDetailed(skippedPw, 'pw-skip.spec.ts')
  assert.equal(out.testCount, 1)
  assert.equal(countPlaywrightTests(parseTs(skippedPw)), 1)
  assert.deepEqual(out.endpoints.map(e => e.path), ['/active'])
  assert.deepEqual(out.issues.filter(i => i.rule === 'no-assertion'), [])

  // describe.concurrent must NOT trigger vacuous-loop-assertion FP
  const concurrentSrc = `
    import { describe, test, expect } from '@playwright/test'
    describe.concurrent('concurrent suite', () => {
      const roles = ['admin', 'viewer']
      test('iterates non-empty describe.concurrent literal', () => {
        for (const role of roles) {
          expect(role).toBeTruthy()
        }
      })
    })
  `
  const cases = extractTestCases(parseTs(concurrentSrc), concurrentSrc)
  assert.equal(cases.length, 1)
  assert.deepEqual(cases[0].vacuousLoops, [], 'describe.concurrent literal array must not be flagged as vacuous loop')
  assert.deepEqual(
    parsePlaywright(concurrentSrc, 'concurrent.spec.ts').filter(i => i.rule === 'vacuous-loop-assertion'),
    []
  )
})

// ── 5. Cypress Active Suites, no-assertion Precision & Chai Matchers ────────

test('WS3B #5: Cypress skips describe.skip/context.skip/xdescribe/xcontext and fixes no-assertion FPs while keeping action-only critical', () => {
  const skippedCy = `
    xdescribe('xdesc', () => {
      it('skipped 1', () => { cy.request('/ignored-1').its('status').should('eq', 401) })
    })
    xcontext('xctx', () => {
      it('skipped 2', () => { cy.visit('/') })
    })
    describe.skip('dskip', () => {
      it('skipped 3', () => { cy.visit('/') })
    })
    context.skip('cskip', () => {
      it('skipped 4', () => { cy.visit('/') })
    })
    describe('active', () => {
      it('active ok', () => {
        cy.request('/active').its('body').should('have.length.gt', 0)
      })
    })
  `
  const skipOut = parseCypressDetailed(skippedCy, 'skip-suite.cy.ts')
  assert.equal(skipOut.testCount, 1)
  assert.equal(countCypressTests(parseTs(skippedCy)), 1)
  assert.deepEqual(skipOut.endpoints.map(e => e.path), ['/active'])
  assert.deepEqual(skipOut.issues.filter(i => i.rule === 'no-assertion'), [])

  const assertPrecisionCy = `
    describe('cypress no-assertion precision', () => {
      it('cy.contains is a built-in assertion', () => {
        cy.visit('/dashboard')
        cy.contains('Welcome back')
      })
      it('chained .contains is a built-in assertion', () => {
        cy.visit('/dashboard')
        cy.get('.banner').contains('Saved')
      })
      it('Testing Library cy.findByRole is a built-in assertion', () => {
        cy.visit('/dashboard')
        cy.findByRole('heading', { name: 'Orders' })
      })
      it('Testing Library cy.findAllByTestId is a built-in assertion', () => {
        cy.visit('/orders')
        cy.findAllByTestId('order-row')
      })
      it('custom asserting cy command satisfies no-assertion', () => {
        cy.visit('/dashboard')
        cy.assertLoggedIn()
        cy.verifyOrder()
        cy.expectBanner()
      })
      it('unknown custom cy command downgrades no-assertion to warning', () => {
        cy.loginAsAdmin()
      })
      it('pure built-in action-only test stays critical', () => {
        cy.visit('/')
        cy.get('button').click()
      })
    })
  `
  const precOut = parseCypressDetailed(assertPrecisionCy, 'prec.cy.ts')
  const noAsserts = precOut.issues.filter(i => i.rule === 'no-assertion')
  assert.equal(noAsserts.length, 2, `expected 2 no-assertion findings, got: ${noAsserts.map(i => `${i.severity}:${i.message}`).join(' | ')}`)
  assert.equal(noAsserts[0].severity, 'warning')
  assert.match(noAsserts[0].message, /unknown custom cy command/)
  assert.equal(noAsserts[1].severity, 'critical')
  assert.match(noAsserts[1].message, /pure built-in action-only/)
})

test('WS3B #5: Cypress Chai have.property(status, code), be.equal/be.eq/to.equal/to.eq, and looksLikeCypress modified suites', () => {
  const cyMatchers = `
    describe('chai & request matchers', () => {
      it('expect(res).to.have.property status 401', () => {
        cy.request({ method: 'GET', url: '/api/secret', failOnStatusCode: false }).then((res) => {
          expect(res).to.have.property('status', 401)
        })
      })
      it('expect(res).to.have.property status 200 triggers status-only-success', () => {
        cy.request('GET', '/api/orders').then((res) => {
          expect(res).to.have.property('status', 200)
        })
      })
      it('expect(res.body).to.have.property status ok counts as body check', () => {
        cy.request('GET', '/api/jobs').then((res) => {
          expect(res).to.have.property('status', 200)
          expect(res.body).to.have.property('status', 'ok')
        })
      })
      it('should be.equal 401', () => {
        cy.request({ method: 'GET', url: '/api/a', failOnStatusCode: false }).its('status').should('be.equal', 401)
      })
      it('should be.eq 403', () => {
        cy.request({ method: 'GET', url: '/api/b', failOnStatusCode: false }).its('status').should('be.eq', 403)
      })
      it('should to.equal 422', () => {
        cy.request({ method: 'POST', url: '/api/c', failOnStatusCode: false }).its('status').should('to.equal', 422)
      })
      it('should to.eq 401', () => {
        cy.request({ method: 'DELETE', url: '/api/d', failOnStatusCode: false }).its('status').should('to.eq', 401)
      })
    })
  `
  const eps = extractCypressEndpoints(cyMatchers, 'chai.cy.ts')
  assert.deepEqual(
    eps.map(e => [e.path, e.status, e.kinds]),
    [
      ['/api/secret', 401, ['unauth']],
      ['/api/orders', 200, ['happy']],
      ['/api/jobs', 200, ['happy']],
      ['/api/a', 401, ['unauth']],
      ['/api/b', 403, ['forbidden']],
      ['/api/c', 422, ['invalid-input']],
      ['/api/d', 401, ['unauth']],
    ]
  )
  const parsed = parseCypressDetailed(cyMatchers, 'chai.cy.ts')
  const statusOnly = parsed.issues.filter(i => i.rule === 'status-only-success')
  assert.equal(statusOnly.length, 1, `expected only /api/orders status-only-success, got: ${statusOnly.map(i => i.message).join(' | ')}`)
  assert.match(statusOnly[0].message, /status 200 triggers status-only-success/)

  // looksLikeCypress with modified suites/tests
  assert.equal(
    looksLikeCypress('login.spec.ts', `describe.only('login', () => { it.only('works', () => { cy.visit('/login') }) })`),
    true
  )
  assert.equal(
    looksLikeCypress('login.spec.ts', `context.only('ctx', () => { specify.only('works', () => { cy.get('h1').should('be.visible') }) })`),
    true
  )
  assert.equal(
    looksLikeCypress('login.spec.ts', `import { test } from '@playwright/test'\ntest.only('pw', async ({ page }) => { await page.goto('/') })`),
    false
  )
})

// ── 6. Rules: no-assertion, missing-await, swallowed-error, conditional, commented-out, ai-app ─

test('WS3B #6: no-assertion skips test.describe.skip via both parsePlaywright and direct Program call', () => {
  const src = `
    import { test } from '@playwright/test'
    test.describe.skip('skipped', () => {
      test('empty inside skipped describe', async ({ page }) => {
        await page.goto('/a')
      })
    })
    test('active empty', async ({ page }) => {
      await page.goto('/b')
    })
  `
  const ast = parseTs(src)
  const direct = noAssertion(ast)
  assert.equal(direct.length, 1)
  assert.match(direct[0].message, /active empty/)

  const viaPw = parsePlaywright(src, 'skip-no-assert.spec.ts').filter(i => i.rule === 'no-assertion')
  assert.equal(viaPw.length, 1)
  assert.match(viaPw[0].message, /active empty/)
})

test('WS3B #6: missing-await suppresses non-Playwright goto/tap while catching Playwright-unique methods on stored locators and newPage() vars', () => {
  const src = `
    import { test, expect } from '@playwright/test'
    test('non-playwright ambiguous sync methods stay suppressed', async ({ page }) => {
      stateMachine.goto('ready')
      mockRouter.goto('/x')
      gesture.tap()
      input.focus()
      el?.click()
      await expect(page.getByRole('main')).toBeVisible()
    })
    test('real playwright missing awaits incl. stored locators and newPage()', async ({ page, context }) => {
      page.goto('/x')
      locator.isVisible()
      this.page.goto('/y')
      page.getByRole('button').textContent()
      page.screenshot()
      uploader.setInputFiles('f.txt')
      dropdown.selectOption('a')
      card.screenshot()
      btn.isVisible()
      btn.isHidden()
      btn.isEnabled()
      btn.isDisabled()
      cb.isChecked()
      titleEl.textContent()
      titleEl.innerText()
      titleEl.innerHTML()
      const tab = await context.newPage()
      tab.goto('/checkout')
      const submitBtn = page.getByRole('button', { name: 'Submit' })
      submitBtn.click()
      const emailInput = page.locator('#email')
      emailInput.fill('qa@example.com')
      await expect(page.getByRole('main')).toBeVisible()
    })
  `
  const hits = parsePlaywright(src, 'missing-await.spec.ts').filter(i => i.rule === 'missing-await')
  assert.deepEqual(
    hits.map(h => h.line),
    [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 29, 31, 33]
  )
  assert.ok(hits.every(h => h.severity === 'critical'))
})

test('WS3B #6: swallowed-error uses AST assertion detection (no critical FP on #expect-close or /assert-status)', () => {
  const src = `
    import { test, expect } from '@playwright/test'
    test('selector containing expect is warning, not critical', async ({ page }) => {
      try {
        await page.click('#expect-close')
      } catch {}
      try {
        // expect(x).toBe(1)
        await page.goto('/assert-status')
      } catch {}
      await fetch('/expect-ok').catch(() => {})
      await expect(page.getByRole('main')).toBeVisible()
    })
    test('real assertions inside try/catch or .catch stay critical', async ({ page }) => {
      try {
        expect(1).toBe(2)
      } catch {}
      try {
        assert.equal(1, 2)
      } catch {}
      await expect(page.getByRole('main')).toBeVisible().catch(() => {})
    })
  `
  const hits = parsePlaywright(src, 'swallow-ast.spec.ts').filter(i => i.rule === 'swallowed-error')
  assert.equal(hits.length, 6, JSON.stringify(hits))
  assert.deepEqual(
    hits.map(h => h.severity),
    ['warning', 'warning', 'warning', 'critical', 'critical', 'critical']
  )
})

test('WS3B #6: playwright-conditional-in-test skips test.skip/fixme/describe.skip and checks test.slow/fail/concurrent/each', () => {
  const src = `
    import { test } from '@playwright/test'
    test.skip('skipped', async ({ page }) => {
      if (Math.random() > 0.5) { await page.goto('/a') }
    })
    test.fixme('fixme', async ({ page }) => {
      if (Math.random() > 0.5) { await page.goto('/b') }
    })
    test.describe.skip('skipped describe', () => {
      test('inner', async ({ page }) => {
        if (Math.random() > 0.5) { await page.goto('/c') }
      })
    })
    test.slow('slow', async ({ page }) => {
      if (Math.random() > 0.5) { await page.goto('/d') }
    })
    test.fail('fail', async ({ page }) => {
      if (Math.random() > 0.5) { await page.goto('/e') }
    })
    test.concurrent('concurrent', async ({ page }) => {
      if (Math.random() > 0.5) { await page.goto('/f') }
    })
    test.each([1, 2])('each %i', async ({ page }) => {
      if (Math.random() > 0.5) { await page.goto('/g') }
    })
  `
  const hits = parsePlaywright(src, 'cond.spec.ts').filter(i => i.rule === 'playwright-conditional-in-test')
  assert.deepEqual(hits.map(h => h.line), [15, 18, 21, 24])
})

test('WS3B #6: commented-out-assertion detects multi-line block comments and Cypress commented assertions without string-literal FPs', () => {
  const src = [
    "const notAComment = '/* expect(x).toBe(1) */'",
    "// cy.visit('/home')",
    "// cy.get('button').click()",
    '/*',
    ' * await expect(res.status()).toBe(200)',
    ' */',
    '/*',
    '  expect(body.id).toBe(1)',
    '*/',
    "// cy.get('h1').should('be.visible')",
    "// cy.contains('Order saved')",
    "/* cy.get('.row').should('have.length', 3) */",
  ].join('\n')
  const hits = commentedOutAssertion(src)
  assert.deepEqual(hits.map(h => h.line), [5, 8, 10, 11, 12])
})

test('WS3B #6: ai-app avoids nondeterministic-exact-match FP on deterministic model-config/settings tests while preserving real LLM TPs', () => {
  const settingsFp = `
    import { test, expect } from '@playwright/test'
    test('updates workspace default model', async ({ request }) => {
      const res = await request.patch('/api/workspace/settings', {
        data: {
          provider: 'openai',
          defaultModel: 'gpt-4',
          embeddingsModel: 'text-embedding-3-small'
        }
      })
      const body = await res.json()
      expect(body.message).toBe('Workspace default model updated successfully')
    })
  `
  assert.deepEqual(scanAiApp(settingsFp), [], 'config/settings test mentioning openai/gpt-4/embeddings must not FP')

  const settingsWithSdkImport = `
    import OpenAI from 'openai'
    test('updates workspace default model', async ({ request }) => {
      const res = await request.patch('/api/workspace/settings', { data: { model: 'gpt-4' } })
      const body = await res.json()
      expect(body.message).toBe('Workspace default model updated successfully')
    })
  `
  assert.deepEqual(
    scanAiApp(settingsWithSdkImport).filter(i => i.rule === 'nondeterministic-exact-match'),
    [],
    'REST status body.message must not trigger nondeterministic-exact-match'
  )

  const realLlmTp = `
    import OpenAI from 'openai'
    test('checks completion reply', async () => {
      const completion = await openai.chat.completions.create({ model: 'gpt-4', messages: [] })
      expect(completion.choices[0].message.content).toBe('Hello! How can I help you with your account today?')
      expect(assistantMessage).toBe('Sure, I can help you reset your password right away.')
    })
  `
  const tpHits = scanAiApp(realLlmTp).filter(i => i.rule === 'nondeterministic-exact-match')
  assert.equal(tpHits.length, 2)
})

// ── 7. CRLF (\r\n) Parity Across Playwright, Cypress, and Vitest ────────────

test('WS3B #7: CRLF (\\r\\n) parity across Playwright, Cypress, and Vitest', () => {
  const pwCrlf = [
    "import { test, expect } from '@playwright/test'",
    "test('crlf pw', async ({ request }) => {",
    "  const res = await request.get('/api/orders')",
    '  const status = res.status()',
    '  expect(status).toBe(401)',
    '  /*',
    '    expect(res.ok()).toBe(true)',
    '  */',
    '})',
  ].join('\r\n')
  const pwOut = parsePlaywrightDetailed(pwCrlf, 'crlf.spec.ts')
  assert.equal(pwOut.testCount, 1)
  assert.deepEqual(pwOut.endpoints.map(e => [e.path, e.status, e.kinds]), [['/api/orders', 401, ['unauth']]])
  assert.deepEqual(pwOut.issues.filter(i => i.rule === 'commented-out-assertion').map(i => i.line), [7])

  const cyCrlf = [
    "describe.only('crlf cy', () => {",
    "  it.only('checks status and contains', () => {",
    "    // cy.contains('Old text')",
    "    cy.request({ method: 'GET', url: '/api/orders', failOnStatusCode: false }).its('status').should('be.equal', 401)",
    '  })',
    '})',
  ].join('\r\n')
  assert.equal(looksLikeCypress('crlf.spec.ts', cyCrlf), true)
  const cyOut = parseCypressDetailed(cyCrlf, 'crlf.cy.ts')
  assert.equal(cyOut.testCount, 1)
  assert.deepEqual(cyOut.endpoints.map(e => [e.path, e.status, e.kinds]), [['/api/orders', 401, ['unauth']]])
  assert.deepEqual(cyOut.issues.filter(i => i.rule === 'commented-out-assertion').map(i => i.line), [3])

  const vitestCrlf = [
    "import request from 'supertest'",
    "import { it, expect } from 'vitest'",
    'const api = request(app)',
    "it('crlf vitest', async () => {",
    "  const { status } = await fetch('/api/orders')",
    '  expect(status).toBe(401)',
    "  await api.del('/api/orders/1').expect(204)",
    '})',
  ].join('\r\n')
  assert.equal(hasHttpApiCall(vitestCrlf), true)
  const vOut = parseVitestApi(vitestCrlf, 'crlf.api.test.ts', 'api')
  assert.equal(vOut.testCount, 1)
  assert.deepEqual(
    vOut.endpoints.map(e => [e.verb, e.path, e.status]),
    [
      ['GET', '/api/orders', 401],
      ['DELETE', '/api/orders/1', 204],
    ]
  )
})

// ── 8. R2 Audit Remediation Regression Tests ────────────────────────────────

test('R2 #1: ts-var-scope extraction, shared AST helpers, and skipped-suite AST rule pruning in Vitest and Cypress', () => {
  assert.equal(createVarScopeTracker, createVarScopeTrackerDirect)
  const mem = firstStmtExpr("obj['status']") as TSESTree.MemberExpression
  assert.equal(extractMemberPropName(mem), 'status')
  const ids: string[] = []
  walkValueIdentifiers(parseTs('const x = a.b + c({ k: d })'), id => { ids.push(id.name) })
  assert.deepEqual(ids, ['x', 'a', 'c', 'd'])

  let visitedSkipped = false
  traverseActiveAst(parseTs("describe.skip('s', () => { expect(true).toBe(true) })"), node => {
    if (node.type === 'Identifier' && node.name === 'expect') visitedSkipped = true
  })
  assert.equal(visitedSkipped, false)

  // Vitest describe.skip must NOT leak per-node AST rules
  const vitestSkipped = `
    import { describe, it, expect } from 'vitest'
    describe.skip('skipped suite', () => {
      it('leaks nothing', async () => {
        expect(true).toBe(true)
        const res = await fetch('/api/skip')
        expect(res.status).toBeLessThan(500)
        try { expect(1).toBe(1) } catch {}
      })
    })
    describe('active suite', () => {
      it('clean', async () => {
        const res = await fetch('/api/ok')
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ id: 1 })
      })
    })
  `
  const vRes = parseVitestApi(vitestSkipped, 'skip-ast.api.test.ts', 'api')
  assert.deepEqual(vRes.issues, [], `Vitest describe.skip leaked issues: ${JSON.stringify(vRes.issues)}`)

  // Cypress context.skip / describe.skip must NOT leak per-node AST rules (cy.wait, tautology, broad-status, swallowed-error)
  const cySkipped = `
    context.skip('skipped context', () => {
      it('leaks nothing', () => {
        cy.wait(2000)
        expect(true).toBe(true)
        cy.request('/api/skip').then((res) => {
          expect(res.status).to.be.below(500)
        })
        try { expect(1).to.eq(1) } catch {}
      })
    })
    describe('active', () => {
      it('clean', () => {
        cy.visit('/')
        cy.get('h1').should('be.visible')
      })
    })
  `
  const cyRes = parseCypressDetailed(cySkipped, 'skip-ast.cy.ts')
  assert.deepEqual(cyRes.issues, [], `Cypress context.skip leaked issues: ${JSON.stringify(cyRes.issues)}`)
})

test('R2 #2: noAssertion and playwrightConditionalInTest are 100% pure/stateless across repeated Program and CallExpression calls', () => {
  const src = `
    import { test } from '@playwright/test'
    test('branchy empty', async ({ page }) => {
      if (Math.random() > 0.5) { await page.goto('/a') }
    })
  `
  const ast = parseTs(src)
  const testCall = (ast.body[1] as TSESTree.ExpressionStatement).expression as TSESTree.CallExpression

  assert.equal(noAssertion(ast).length, 1)
  assert.equal(noAssertion(testCall).length, 1, 'noAssertion(CallExpression) must remain stateless after noAssertion(Program)')
  assert.equal(noAssertion(ast).length, 1)

  assert.equal(playwrightConditionalInTest(ast).length, 1)
  assert.equal(playwrightConditionalInTest(testCall).length, 1, 'playwrightConditionalInTest(CallExpression) must remain stateless after Program call')
  assert.equal(playwrightConditionalInTest(ast).length, 1)
})

test('R2 #3: hasHttpApiCall fallback regex is linear-time (no ReDoS on 15,000 unclosed request() tokens)', () => {
  const payload = 'request('.repeat(15_000)
  const t0 = performance.now()
  const result = hasHttpApiCall(payload)
  const elapsed = performance.now() - t0
  assert.equal(result, false)
  assert.ok(elapsed < 250, `hasHttpApiCall took ${elapsed.toFixed(1)}ms on 15k unclosed request( (expected < 250ms)`)
  assert.equal(hasHttpApiCall("const broken = ; request(app).get('/users')"), true)
})

test('R2 #4: extractCallContext lexical scoping, Headers.set/property mutations, inline-login reqOpts, and status-only-success precision', () => {
  // 4a. Lexical block scope: inner shadowed const opts = {} in step 1 must NOT override outer opts in step 2
  const scopedSrc = `
    import { test, expect } from '@playwright/test'
    test('other user cannot access order across steps', async ({ request }) => {
      const opts = { headers: { Authorization: 'Bearer userB-token' } }
      await test.step('step 1 without auth', async () => {
        const opts = {}
        const r1 = await request.get('/api/orders/1', opts)
        expect(r1.status()).toBe(401)
      })
      await test.step('step 2 other user', async () => {
        const r2 = await request.get('/api/orders/2', opts)
        expect(r2.status()).toBe(404)
      })
    })
  `
  const scopedEps = extractPlaywrightEndpoints(scopedSrc, 'scoped.spec.ts')
  assert.deepEqual(
    scopedEps.map(e => [e.path, e.status, e.kinds]),
    [
      ['/api/orders/1', 401, ['unauth']],
      ['/api/orders/2', 404, ['cross-user']],
    ]
  )

  // 4b. Headers.set('Authorization', ...) and headers.Authorization = ... tracked in multi-call tests
  const mutSrc = `
    import { it, expect } from 'vitest'
    it('other user cannot read via Headers.set or property mutation', async () => {
      const created = await fetch('/api/orders', { method: 'POST', headers: { Authorization: 'Bearer userA' } })
      expect(created.status).toBe(201)

      const h1 = new Headers()
      h1.set('Authorization', 'Bearer userB')
      const r1 = await fetch('/api/orders/1', { headers: h1 })
      expect(r1.status).toBe(404)

      const h2: Record<string, string> = {}
      h2.Authorization = 'Bearer userC'
      const r2 = await fetch('/api/orders/2', { headers: h2 })
      expect(r2.status).toBe(404)
    })
  `
  const mutEps = extractVitestEndpoints(mutSrc, 'mut.api.test.ts')
  assert.deepEqual(
    mutEps.map(e => [e.path, e.status, e.kinds]),
    [
      ['/api/orders', 201, ['happy']],
      ['/api/orders/1', 404, ['cross-user']],
      ['/api/orders/2', 404, ['cross-user']],
    ]
  )

  // 4c. Options variable with inline login HTTP call keeps its explicit Authorization header
  const inlineLoginSrc = `
    import { test, expect } from '@playwright/test'
    test('other user cannot access order with inline login reqOpts', async ({ request }) => {
      const created = await request.post('/api/orders', {
        headers: { Authorization: 'Bearer userA' },
        data: { sku: 'BOOK' }
      })
      expect(created.status()).toBe(201)
      const { id } = await created.json()

      const reqOpts = {
        headers: {
          Authorization: \`Bearer \${(await (await request.post('/api/login', { data: { user: 'userB' } })).json()).token}\`
        }
      }
      const res = await request.get(\`/api/orders/\${id}\`, reqOpts)
      expect(res.status()).toBe(404)
    })
  `
  const inlineEps = extractPlaywrightEndpoints(inlineLoginSrc, 'inline-login.spec.ts')
  const getEp = inlineEps.find(e => e.verb === 'GET' && e.path === '/api/orders/:id')
  assert.deepEqual(getEp?.kinds, ['cross-user'], `expected cross-user BOLA, got ${JSON.stringify(getEp)}`)

  // 4d. Renamed destructured status triggers status-only-success in Vitest
  const renamedDestructSrc = `
    import { it, expect } from 'vitest'
    it('creates order checking only renamed status', async () => {
      const { status: code } = await fetch('/api/orders', { method: 'POST' })
      expect(code).toBe(201)
    })
    it('creates order checking renamed status AND body', async () => {
      const res = await fetch('/api/orders', { method: 'POST' })
      const { status: code } = res
      expect(code).toBe(201)
      expect((await res.json()).id).toBe(42)
    })
  `
  const renamedParsed = parseVitestApi(renamedDestructSrc, 'renamed-status.api.test.ts', 'api')
  const statusOnlyHits = renamedParsed.issues.filter(i => i.rule === 'status-only-success')
  assert.equal(statusOnlyHits.length, 1, `expected 1 status-only-success, got: ${JSON.stringify(statusOnlyHits)}`)
  assert.match(statusOnlyHits[0].message, /only renamed status/)

  // 4e. expect(body.status).toBe(200) must NOT false-positive status-only-success in Playwright
  const bodyStatusPw = `
    import { test, expect } from '@playwright/test'
    test('verifies payload status field only', async ({ request }) => {
      const res = await request.get('/api/jobs/1')
      const body = await res.json()
      expect(body.status).toBe(200)
    })
    test('verifies HTTP status AND payload status field', async ({ request }) => {
      const res = await request.get('/api/jobs/2')
      expect(res.status()).toBe(200)
      const body = await res.json()
      expect(body.status).toBe('completed')
    })
  `
  const bodyStatusOut = parsePlaywrightDetailed(bodyStatusPw, 'body-status.spec.ts')
  assert.deepEqual(
    bodyStatusOut.issues.filter(i => i.rule === 'status-only-success'),
    [],
    'body.status must not trigger status-only-success'
  )
})

test('R2 #5: Cypress dynamic-URL cy.request no-assertion precision & non-terminal cy.contains/cy.findBy* action chains', () => {
  const src = `
    describe('cypress R2 precision', () => {
      it('dynamic url cy.request defaults failOnStatusCode true', () => {
        const url = getOrdersUrl()
        cy.request(url)
      })
      it('dynamic url options object cy.request defaults failOnStatusCode true', () => {
        const url = getOrdersUrl()
        cy.request({ method: 'GET', url })
      })
      it('dynamic url cy.request with failOnStatusCode false and no assert stays critical', () => {
        const url = getOrdersUrl()
        cy.request({ method: 'GET', url, failOnStatusCode: false })
      })
      it('non-terminal cy.contains().click() stays critical no-assertion', () => {
        cy.visit('/form')
        cy.contains('Submit').click()
      })
      it('non-terminal cy.findByRole().type() stays critical no-assertion', () => {
        cy.visit('/form')
        cy.findByRole('textbox').type('hello')
      })
      it('terminal cy.contains() and cy.findByRole() still satisfy no-assertion', () => {
        cy.visit('/form')
        cy.contains('Submit').click()
        cy.contains('Saved')
        cy.findByRole('status')
      })
    })
  `
  const out = parseCypressDetailed(src, 'r2-cy.cy.ts')
  const noAsserts = out.issues.filter(i => i.rule === 'no-assertion')
  assert.equal(
    noAsserts.length,
    3,
    `expected 3 no-assertion findings, got: ${noAsserts.map(i => `${i.severity}:${i.message}`).join(' | ')}`
  )
  assert.match(noAsserts[0].message, /failOnStatusCode false/)
  assert.match(noAsserts[1].message, /cy\.contains\(\)\.click\(\)/)
  assert.equal(noAsserts[1].severity, 'critical')
  assert.match(noAsserts[2].message, /cy\.findByRole\(\)\.type\(\)/)
  assert.equal(noAsserts[2].severity, 'critical')
})

test('R2 #6: swallowed-error keeps expect(deleteOrder(1)).resolves.toBe(true).catch(() => {}) critical while allowing cleanup .catch', () => {
  const src = `
    import { test, expect } from '@playwright/test'
    test('swallowed assertion wrapping delete call stays critical', async () => {
      await deleteOrder(1).catch(() => {})
      await expect(deleteOrder(1)).resolves.toBe(true).catch(() => {})
    })
  `
  const hits = parsePlaywright(src, 'swallow-delete.spec.ts').filter(i => i.rule === 'swallowed-error')
  assert.equal(hits.length, 1, `expected 1 critical swallowed-error, got: ${JSON.stringify(hits)}`)
  assert.equal(hits[0].severity, 'critical')
  assert.equal(hits[0].line, 5)
})

test('R2-polish #4: missing-await ignores browser-context evaluate callbacks and parameter-shadowed DOM vars while catching all stored-locator cases', () => {
  const safeSrc = `
    import { test, expect } from '@playwright/test'

    function syncClickDom(btn: HTMLButtonElement) {
      btn.click()
      btn.focus()
    }

    const syncArrow = (el: HTMLElement, row: HTMLElement) => {
      el.click()
      row.focus()
    }

    test('browser evaluate callbacks and shadowed params produce 0 missing-await FPs', async ({ page, frame }) => {
      const btn = page.getByRole('button', { name: 'Save' })
      const el = page.locator('#target')
      const row = page.getByRole('row').first()
      await page.evaluate((el) => {
        el.click()
        el.focus()
      })
      await frame.evaluate(() => {
        const node = document.querySelector('button')!
        node.click()
        node.focus()
      })
      await btn.evaluate((node) => {
        node.click()
        node.focus()
      })
      await row.evaluateAll((nodes) => {
        nodes.forEach((n) => { n.click() })
      })
      await page.evaluateHandle((el) => {
        el.focus()
        return el
      })
      await page.$eval('#btn', (el) => {
        el.click()
        el.focus()
      })
      await page.$$eval('.item', (els) => {
        els[0].click()
      })
      const items: HTMLButtonElement[] = []
      items.forEach((btn) => {
        btn.click()
      })
      syncClickDom(items[0])
      syncArrow(items[0], items[0])
      await expect(el).toBeVisible()
    })
  `
  assert.deepEqual(
    parsePlaywright(safeSrc, 'eval-and-shadow.spec.ts').filter(i => i.rule === 'missing-await'),
    [],
    'browser evaluate callbacks and shadowed params must not trigger missing-await'
  )

  const badStoredSrc = `
    import { test, expect } from '@playwright/test'
    test('all 10 stored-locator cases still fire critical missing-await', async ({ page, context }) => {
      const tab = await context.newPage()
      tab.goto('/checkout')
      const upload = page.locator('input[type="file"]')
      upload.setInputFiles('doc.pdf')
      const modal = page.getByRole('dialog')
      modal.isVisible()
      const row = page.getByRole('row').first()
      row.click()
      const submitBtn = page.getByRole('button', { name: 'Submit' })
      submitBtn.click()
      const emailInput = page.locator('#email')
      emailInput.fill('qa@example.com')
      const childRow = row.filter({ hasText: 'Order #1' })
      childRow.click()
      const main = page.mainFrame()
      main.goto('/frame')
      const embedded = page.frameLocator('iframe')
      embedded.click()
      const card = page.getByTestId('card')
      card.dblclick()
      await expect(page.getByRole('main')).toBeVisible()
    })
  `
  const badHits = parsePlaywright(badStoredSrc, 'stored-locators.spec.ts').filter(i => i.rule === 'missing-await')
  assert.deepEqual(
    badHits.map(h => h.line),
    [5, 7, 9, 11, 13, 15, 17, 19, 21, 23]
  )
  assert.ok(badHits.every(h => h.severity === 'critical'))
})

test('R2-polish #6a: Cypress isChainedIntoActionCommand walks traversal/query commands before action while keeping .should/terminal intact', () => {
  const src = `
    describe('cypress chained action precision', () => {
      it('cy.contains().first().click() stays critical no-assertion', () => {
        cy.visit('/form')
        cy.contains('Submit').first().click()
      })
      it('cy.contains() through traversal commands into click() stays critical no-assertion', () => {
        cy.visit('/table')
        cy.contains('Order #1').parent().closest('tr').find('button').eq(0).scrollIntoView().click()
      })
      it('cy.findByRole() through children().last().as().click() stays critical no-assertion', () => {
        cy.visit('/list')
        cy.findByRole('list').children().last().as('lastItem').click()
      })
      it('cy.contains().first().should() satisfies assertion', () => {
        cy.visit('/form')
        cy.contains('Submit').first().should('be.visible')
      })
      it('terminal cy.contains().first() satisfies assertion', () => {
        cy.visit('/form')
        cy.contains('Saved').first()
      })
    })
  `
  const out = parseCypressDetailed(src, 'chained-action.cy.ts')
  const noAsserts = out.issues.filter(i => i.rule === 'no-assertion')
  assert.equal(
    noAsserts.length,
    3,
    `expected 3 critical no-assertion findings, got: ${noAsserts.map(i => `${i.severity}:${i.message}`).join(' | ')}`
  )
  assert.ok(noAsserts.every(i => i.severity === 'critical'))
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../../src/utils/config.js'
import { parseJava } from '../../src/parsers/java-model.js'
import { hasHttpApiCall, extractVitestEndpoints, parseVitestApi } from '../../src/parsers/vitest-api.js'
import { looksLikeCypress, extractCypressEndpoints, parseCypressDetailed } from '../../src/parsers/cypress.js'
import { looksLikeRestAssured, extractRestAssuredEndpoints } from '../../src/parsers/rest-assured.js'
import { countTests } from '../../src/test-count.js'

// ── Config: scanUnitTests ───────────────────────────────────────────────────

test('config: scanUnitTests defaults to undefined and loads when explicitly set', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-cfg-r1-'))
  try {
    const emptyResolved = await loadConfig(dir)
    assert.equal(emptyResolved.config?.scanUnitTests, undefined)

    await mkdir(path.join(dir, '.testpulse'), { recursive: true })
    await writeFile(path.join(dir, '.testpulse', 'config.json'), JSON.stringify({ scanUnitTests: true }))
    const enabled = await loadConfig(dir)
    assert.equal(enabled.config?.scanUnitTests, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── JavaModel: rawBody ──────────────────────────────────────────────────────

test('java-model: rawBody keeps strings while blanking comments and preserving line offsets', () => {
  const src = `class ApiTest {
  @Test
  void testEndpoint() {
    // given().when().get("/commented-out")
    given()
      .when()
      .get("/users/{id}", id)
      .then()
      .statusCode(200);
  }
}`
  const parsed = parseJava(src)
  assert.equal(parsed.methods.length, 1)
  const m = parsed.methods[0]
  assert.ok(m.rawBody)
  assert.ok(!m.rawBody.includes('/commented-out'), 'comments must remain blanked in rawBody')
  assert.ok(m.rawBody.includes('"/users/{id}"'), 'string literals must be preserved in rawBody')
  assert.ok(!m.body.includes('/users/{id}'), 'masked body still blanks string contents')
  assert.equal(m.rawBody.split('\n').length, m.body.split('\n').length)
})

// ── Vitest / Jest API: hasHttpApiCall ───────────────────────────────────────

test('vitest-api hasHttpApiCall: positive cases for supertest, fetch, axios, and ky', () => {
  assert.equal(hasHttpApiCall(`import { it } from 'vitest'\nit('a', async () => { await fetch('/api/users') })`), true)
  assert.equal(hasHttpApiCall(`it('a', async () => { await globalThis.fetch('https://example.com/health') })`), true)
  assert.equal(hasHttpApiCall(`import axios from 'axios'\nit('a', async () => { await axios.get('/orders') })`), true)
  assert.equal(hasHttpApiCall(`import axios from 'axios'\nconst api = axios.create({ baseURL: '/api' })\nit('a', async () => { await api.post('/orders', {}) })`), true)
  assert.equal(hasHttpApiCall(`import axios from 'axios'\nit('a', async () => { await axios({ method: 'DELETE', url: '/orders/1' }) })`), true)
  assert.equal(hasHttpApiCall(`import ky from 'ky'\nit('a', async () => { await ky.post('/items', { json: {} }) })`), true)
  assert.equal(hasHttpApiCall(`import ky from 'ky'\nconst client = ky.create({ prefixUrl: '/v1' })\nit('a', async () => { await client.get('/items') })`), true)
  assert.equal(hasHttpApiCall(`import request from 'supertest'\nit('a', async () => { await request(app).get('/users').expect(200) })`), true)
  assert.equal(hasHttpApiCall(`const request = require('supertest')\nconst agent = request.agent(app)\nit('a', async () => { await agent.post('/login') })`), true)
})

test('vitest-api hasHttpApiCall: negative / anti-FP cases for comments, strings, test titles, and plain unit tests', () => {
  const onlyCommentsAndStrings = `
    import { describe, it, expect } from 'vitest'
    // should not fetch('/users') or call axios.get('/orders')
    /* request(app).post('/items') */
    describe('fetch helper unit tests', () => {
      it('fetches from cache without calling axios.post or ky.get', () => {
        const msg = 'fetch("https://example.com")'
        const note = \`axios.delete('/items/1')\`
        expect(msg).toContain('fetch')
        expect(note).toContain('axios')
      })
    })
  `
  assert.equal(hasHttpApiCall(onlyCommentsAndStrings), false)

  const repoMethod = `
    import { it, expect } from 'vitest'
    it('reads from repo', () => {
      const repo = { fetch: () => [1, 2] }
      expect(repo.fetch()).toEqual([1, 2])
    })
  `
  assert.equal(hasHttpApiCall(repoMethod), false)
})

// ── Vitest / Jest API: endpoint extraction ──────────────────────────────────

test('vitest-api extractVitestEndpoints: extracts supertest, fetch, axios, and ky with status & security kinds', () => {
  const supertestSrc = `
    import request from 'supertest'
    import { describe, it, expect } from 'vitest'
    describe('Orders API', () => {
      it('creates order with auth', async () => {
        await request(app)
          .post('/orders')
          .set('Authorization', 'Bearer token')
          .send({ item: 'book' })
          .expect(201)
      })
      it('rejects unauthenticated request', async () => {
        const agent = request.agent(app)
        await agent.get('/orders').expect(401)
      })
      it('blocks other user order', async () => {
        const res = await request(app)
          .get('/orders/' + orderId)
          .set('Authorization', 'Bearer userB')
        expect(res.status).toBe(403)
      })
    })
  `
  const stCalls = extractVitestEndpoints(supertestSrc, 'orders.api.test.ts')
  assert.equal(stCalls.length, 3)
  assert.deepEqual(stCalls[0], {
    verb: 'POST', path: '/orders', file: 'orders.api.test.ts', line: 6,
    scenarioName: 'creates order with auth', via: 'direct', kinds: ['happy'], status: 201
  })
  assert.equal(stCalls[1].verb, 'GET')
  assert.equal(stCalls[1].status, 401)
  assert.deepEqual(stCalls[1].kinds, ['unauth'])
  assert.equal(stCalls[2].path, '/orders/:id')
  assert.equal(stCalls[2].status, 403)
  assert.deepEqual(stCalls[2].kinds, ['cross-user'])

  const fetchAxiosKySrc = `
    import axios from 'axios'
    import ky from 'ky'
    import { it, expect } from 'vitest'

    const api = axios.create({ baseURL: '/api' })
    const k = ky.create({ prefixUrl: '/v1' })

    it('lists items via fetch', async () => {
      const res = await fetch(\`\${BASE}/items\`)
      expect(res.ok).toBe(true)
    })

    it('ignores negated status check', async () => {
      const res = await fetch('/items/1', { method: 'DELETE' })
      expect(res.status).not.toBe(401)
    })

    it('rejects invalid input via axios try/catch', async () => {
      try {
        await api.post('/items', { sku: '' })
      } catch (err) {
        expect(err.response?.status).toBe(422)
      }
    })

    it('rejects forbidden via axios .rejects', async () => {
      await expect(axios.get('/admin/stats')).rejects.toMatchObject({ response: { status: 403 } })
    })

    it('updates item via ky', async () => {
      const res = await k.put(\`/items/\${id}\`, { json: { qty: 2 } })
      expect(res.status).toBe(200)
    })
  `
  const calls = extractVitestEndpoints(fetchAxiosKySrc, 'clients.test.ts')
  assert.equal(calls.length, 5)
  assert.equal(calls[0].verb, 'GET')
  assert.equal(calls[0].path, '/items')
  assert.equal(calls[0].status, 200)
  assert.deepEqual(calls[0].kinds, ['happy'])

  assert.equal(calls[1].verb, 'DELETE')
  assert.equal(calls[1].status, null)

  assert.equal(calls[2].verb, 'POST')
  assert.equal(calls[2].path, '/api/items')
  assert.equal(calls[2].status, 422)
  assert.deepEqual(calls[2].kinds, ['invalid-input'])

  assert.equal(calls[3].verb, 'GET')
  assert.equal(calls[3].path, '/admin/stats')
  assert.equal(calls[3].status, 403)
  assert.deepEqual(calls[3].kinds, ['forbidden'])

  assert.equal(calls[4].verb, 'PUT')
  assert.equal(calls[4].path, '/v1/items/:id')
  assert.equal(calls[4].status, 200)
})

// ── Vitest / Jest API: quality rules & Supertest .expect handling ───────────

test('vitest-api parseVitestApi: Supertest .expect(200) triggers status-only-success, while body .expect does not', () => {
  const statusOnlySrc = `
    import request from 'supertest'
    import { it } from 'vitest'
    it('gets users status only', async () => {
      await request(app).get('/users').expect(200)
    })
  `
  const res1 = parseVitestApi(statusOnlySrc, 'users.api.test.ts', 'api')
  assert.ok(!res1.issues.some(i => i.rule === 'no-assertion'), 'Supertest .expect(200) must satisfy no-assertion')
  assert.ok(res1.issues.some(i => i.rule === 'status-only-success'), 'bare .expect(200) must trigger status-only-success')

  const bodyCheckedSrc = `
    import request from 'supertest'
    import { it, expect } from 'vitest'
    it('creates user with object expect', async () => {
      await request(app).post('/users').send({ name: 'Ada' }).expect(201).expect({ name: 'Ada' })
    })
    it('checks callback expect', async () => {
      await request(app).get('/users/1').expect(200).expect((res) => {
        if (!res.body.id) throw new Error('missing id')
      })
    })
    it('rejects unauth cleanly', async () => {
      await request(app).get('/users').expect(401)
    })
  `
  const res2 = parseVitestApi(bodyCheckedSrc, 'users-good.api.test.ts', 'api')
  assert.deepEqual(res2.issues, [])
})

test('vitest-api parseVitestApi: happy-path-only, tautological, vacuous-loop, weak-assertion, and mode=unit exclusions', () => {
  const badApiSrc = `
    import { it, expect } from 'vitest'
    it('gets orders', async () => {
      const res = await fetch('/orders')
      expect(res.ok).toBe(true)
    })
    it('lists orders', async () => {
      const res = await fetch('/orders')
      expect(res.status).toBe(200)
    })
    it('checks loop without emptiness check', async () => {
      const res = await fetch('/orders')
      const items = await res.json()
      for (const item of items) {
        expect(item.id).toBeDefined()
      }
    })
    it('rejects bad token', async () => {
      const res = await fetch('/orders')
      expect(res.status).toBe(200)
    })
  `
  const apiOut = parseVitestApi(badApiSrc, 'bad.api.test.ts', 'api')
  const apiRules = new Set(apiOut.issues.map(i => i.rule))
  assert.ok(apiRules.has('status-only-success'))
  assert.ok(apiRules.has('happy-path-only'))
  assert.ok(apiRules.has('vacuous-loop-assertion'))
  assert.ok(apiRules.has('name-body-mismatch'))

  const unitSrc = `
    import { it, expect } from 'vitest'
    it('empty test', () => {})
    it('tautological', () => { expect(true).toBeTruthy() })
    it('weak', () => { const v = compute(); expect(v).toBeDefined() })
    it('swallows', () => { try { work() } catch (e) {} })
    // expect(a).toBe(b)
    it('unit status object check', () => {
      const res = { status: 200 }
      expect(res.status).toBe(200)
    })
  `
  const unitOut = parseVitestApi(unitSrc, 'math.test.ts', 'unit')
  const unitRules = new Set(unitOut.issues.map(i => i.rule))
  assert.ok(unitRules.has('no-assertion'))
  assert.ok(unitRules.has('tautological-assertion'))
  assert.ok(unitRules.has('weak-assertion-only'))
  assert.ok(unitRules.has('swallowed-error'))
  assert.ok(unitRules.has('commented-out-assertion'))
  assert.ok(!unitRules.has('status-only-success'), 'unit mode must not emit status-only-success')
  assert.ok(!unitRules.has('happy-path-only'), 'unit mode must not emit happy-path-only')
  assert.ok(!unitRules.has('no-hard-wait'), 'vitest-api must not emit Playwright-DOM rules')
  assert.ok(!unitRules.has('missing-await'), 'vitest-api must not emit Playwright-DOM rules')
})

// ── Cypress: detection, rules, and cy.request extraction ────────────────────

test('cypress looksLikeCypress: positive and negative cases', () => {
  assert.equal(looksLikeCypress('cypress/e2e/login.cy.ts', 'it("a", () => {})'), true)
  assert.equal(looksLikeCypress('cypress/e2e/login.cy.js', 'it("a", () => {})'), true)
  assert.equal(looksLikeCypress('e2e/login.spec.ts', `import 'cypress'\nit('a', () => {})`), true)
  assert.equal(looksLikeCypress('e2e/login.spec.ts', `describe('login', () => { it('works', () => { cy.visit('/') }) })`), true)
  assert.equal(looksLikeCypress('e2e/login.spec.ts', `import { test } from '@playwright/test'\ntest('a', async ({ page }) => { await page.goto('/') })`), false)
})

test('cypress no-hard-wait: flags cy.wait(number) and helper sleep, excludes cy.wait("@alias")', () => {
  const src = `
    describe('waits', () => {
      it('bad numeric wait', () => {
        cy.visit('/')
        cy.wait(1500)
        helpers.sleep(200)
        cy.get('h1').should('be.visible')
      })
      it('good alias waits', () => {
        cy.intercept('GET', '/api/users').as('getUsers')
        cy.intercept('GET', '/api/roles').as('getRoles')
        cy.visit('/')
        cy.wait('@getUsers')
        cy.wait(['@getUsers', '@getRoles'])
        cy.get('h1').should('be.visible')
      })
    })
  `
  const out = parseCypressDetailed(src, 'waits.cy.ts')
  const hardWaits = out.issues.filter(i => i.rule === 'no-hard-wait')
  assert.deepEqual(hardWaits.map(i => i.line), [5, 6])
})

test('cypress no-assertion: positive and negative cases including failOnStatusCode: false', () => {
  const src = `
    describe('assertions', () => {
      it('click only has no assertion', () => {
        cy.visit('/')
        cy.get('button').click()
      })
      it('helper only emits warning', () => {
        loginPage.submitCredentials('a', 'b')
      })
      it('failOnStatusCode false without assertion is flagged', () => {
        cy.request({ method: 'GET', url: '/api/items', failOnStatusCode: false })
      })
      it('uses should', () => {
        cy.get('h1').should('contain', 'Hello')
      })
      it('uses and', () => {
        cy.get('h1').should('be.visible').and('contain', 'Hello')
      })
      it('uses chai expect and assert', () => {
        expect(1 + 1).to.eq(2)
        assert.isTrue(true)
      })
      it('uses asserting helper', () => {
        loginPage.verifyLoggedIn()
      })
      specify('uses default cy.request status check', () => {
        cy.request('/api/health')
      })
    })
  `
  const out = parseCypressDetailed(src, 'assertions.cy.ts')
  const noAsserts = out.issues.filter(i => i.rule === 'no-assertion')
  assert.equal(noAsserts.length, 3)
  assert.equal(noAsserts[0].severity, 'critical')
  assert.match(noAsserts[0].message, /click only/)
  assert.equal(noAsserts[1].severity, 'warning')
  assert.match(noAsserts[1].message, /helper only/)
  assert.equal(noAsserts[2].severity, 'critical')
  assert.match(noAsserts[2].message, /failOnStatusCode false/)
})

test('cypress status-only-success: flags API-only status checks, ignores body checks and cy.visit UI setup', () => {
  const src = `
    describe('API & UI', () => {
      it('checks only status via its', () => {
        cy.request('GET', '/api/orders').its('status').should('eq', 200)
      })
      it('checks only status via then', () => {
        cy.request('/api/orders').then((res) => {
          expect(res.status).to.eq(200)
        })
      })
      it('verifies response body', () => {
        cy.request('GET', '/api/orders').its('body').should('have.length.gt', 0)
      })
      it('verifies body inside then', () => {
        cy.request('POST', '/api/orders', { sku: 'A' }).then((res) => {
          expect(res.status).to.eq(201)
          expect(res.body.id).to.be.a('string')
        })
      })
      it('uses cy.request to seed auth before UI assertions', () => {
        cy.request('POST', '/api/login', { user: 'ada', pass: 'pw' })
        cy.visit('/dashboard')
        cy.contains('Welcome, Ada').should('be.visible')
      })
      it('health check endpoint is alive', () => {
        cy.request('/api/health').its('status').should('eq', 200)
      })
      it('rejects unauthorized request with 401', () => {
        cy.request({ method: 'GET', url: '/api/admin', failOnStatusCode: false }).its('status').should('eq', 401)
      })
    })
  `
  const out = parseCypressDetailed(src, 'status.cy.ts')
  const statusOnly = out.issues.filter(i => i.rule === 'status-only-success')
  assert.equal(statusOnly.length, 2)
  assert.match(statusOnly[0].message, /checks only status via its/)
  assert.match(statusOnly[1].message, /checks only status via then/)
})

test('cypress extractCypressEndpoints: supports all 3 cy.request overloads and status extraction', () => {
  const src = `
    describe('Security', () => {
      it('overload 1 string url', () => {
        cy.request('/api/orders').its('status').should('eq', 200)
      })
      it('overload 2 method + url + body', () => {
        cy.request('POST', '/api/orders', { sku: 'X' }).then((res) => {
          expect(res.status).to.eq(201)
        })
      })
      it('overload 3 options object unauth 401', () => {
        cy.request({ method: 'DELETE', url: '/api/orders/42', failOnStatusCode: false })
          .its('status')
          .should('eq', 401)
      })
      it('invalid input 422 via oneOf', () => {
        cy.request({ method: 'POST', url: '/api/orders', body: {}, failOnStatusCode: false })
          .its('status')
          .should('be.oneOf', [400, 422])
      })
      it('ignores negated status check', () => {
        cy.request({ method: 'GET', url: '/api/secret', failOnStatusCode: false })
          .should((res) => { expect(res.status).to.not.eq(401) })
      })
    })
  `
  const eps = extractCypressEndpoints(src, 'sec.cy.ts')
  assert.equal(eps.length, 5)
  assert.equal(eps[0].verb, 'GET')
  assert.equal(eps[0].path, '/api/orders')
  assert.equal(eps[0].status, 200)
  assert.deepEqual(eps[0].kinds, ['happy'])

  assert.equal(eps[1].verb, 'POST')
  assert.equal(eps[1].status, 201)

  assert.equal(eps[2].verb, 'DELETE')
  assert.equal(eps[2].path, '/api/orders/42')
  assert.equal(eps[2].status, 401)
  assert.deepEqual(eps[2].kinds, ['unauth'])

  assert.equal(eps[3].verb, 'POST')
  assert.equal(eps[3].status, 400)
  assert.deepEqual(eps[3].kinds, ['invalid-input'])

  assert.equal(eps[4].status, null)
})

// ── REST Assured (Java) ─────────────────────────────────────────────────────

test('rest-assured looksLikeRestAssured: detects REST Assured and excludes Mockito BDDMockito.given', () => {
  const restSrc = `
    import io.restassured.RestAssured;
    import static io.restassured.RestAssured.given;
    class OrdersApiTest {
      @Test void listsOrders() {
        given().when().get("/orders").then().statusCode(200);
      }
    }
  `
  assert.equal(looksLikeRestAssured(restSrc), true)

  const noImportRest = `
    class ApiSpec {
      @Test void checks() {
        given()
          .header("X-Test", "1")
        .when()
          .post("/items")
        .then()
          .statusCode(201);
      }
    }
  `
  assert.equal(looksLikeRestAssured(noImportRest), true)

  const mockitoSrc = `
    import static org.mockito.BDDMockito.given;
    import org.junit.jupiter.api.Test;
    class OrderServiceTest {
      @Test void returnsOrder() {
        given(orderRepo.findById(1L)).willReturn(Optional.of(order));
        Order result = service.getOrder(1L);
        assertEquals(1L, result.getId());
      }
    }
  `
  assert.equal(looksLikeRestAssured(mockitoSrc), false)

  const commentedRest = `
    import org.junit.jupiter.api.Test;
    class PlainUnitTest {
      // RestAssured.given().when().get("/orders").then().statusCode(200);
      @Test void adds() { assertEquals(2, 1 + 1); }
    }
  `
  assert.equal(looksLikeRestAssured(commentedRest), false)
})

test('rest-assured extractRestAssuredEndpoints: verbs, path params, basePath, statusCode variants, and security kinds', () => {
  const javaSrc = `
    import io.restassured.RestAssured;
    import io.restassured.http.Method;
    import io.restassured.response.Response;
    import org.apache.http.HttpStatus;
    import org.junit.jupiter.api.Test;
    import static io.restassured.RestAssured.given;
    import static org.hamcrest.Matchers.*;

    class OrdersSecurityTest {
      @Test
      void createsOrder() {
        given()
          .basePath("/v1")
          .header("Authorization", "Bearer " + token)
          .body("{\\"sku\\":\\"A\\"}")
        .when()
          .post("/orders")
        .then()
          .statusCode(201);
      }

      @Test
      void rejectsUnauthenticatedRead() {
        given()
        .when()
          .get("/orders/{id}", orderId)
        .then()
          .statusCode(HttpStatus.SC_UNAUTHORIZED);
      }

      @Test
      void forbidsOtherUserDelete() {
        Response res = given()
          .auth().oauth2(otherUserToken)
        .when()
          .delete("/orders/" + orderId);
        res.then().statusCode(is(403));
      }

      @Test
      void rejectsInvalidPatchViaRequestMethod() {
        Response res = given()
          .header("Authorization", "Bearer " + token)
        .when()
          .request(Method.PATCH, "/orders/{id}/items/{itemId}", orderId, itemId);
        assertEquals(422, res.statusCode());
      }

      @Test
      void handlesAnyOfBadInput() {
        given()
          .header("Authorization", "Bearer " + token)
        .when()
          .put("/orders/{id}", orderId)
        .then()
          .statusCode(anyOf(is(400), is(422)));
      }

      @Disabled
      @Test
      void ignoredTest() {
        given().when().get("/ignored").then().statusCode(200);
      }
    }
  `
  const eps = extractRestAssuredEndpoints(javaSrc, 'OrdersSecurityTest.java')
  assert.equal(eps.length, 5)

  assert.equal(eps[0].verb, 'POST')
  assert.equal(eps[0].path, '/v1/orders')
  assert.equal(eps[0].status, 201)
  assert.deepEqual(eps[0].kinds, ['happy'])

  assert.equal(eps[1].verb, 'GET')
  assert.equal(eps[1].path, '/orders/:id')
  assert.equal(eps[1].status, 401)
  assert.deepEqual(eps[1].kinds, ['unauth'])

  assert.equal(eps[2].verb, 'DELETE')
  assert.equal(eps[2].path, '/orders/:id')
  assert.equal(eps[2].status, 403)
  assert.deepEqual(eps[2].kinds, ['cross-user'])

  assert.equal(eps[3].verb, 'PATCH')
  assert.equal(eps[3].path, '/orders/:id/items/:id')
  assert.equal(eps[3].status, 422)
  assert.deepEqual(eps[3].kinds, ['invalid-input'])

  assert.equal(eps[4].verb, 'PUT')
  assert.equal(eps[4].path, '/orders/:id')
  assert.equal(eps[4].status, 400)
  assert.deepEqual(eps[4].kinds, ['invalid-input'])
})

// ── test-count.ts ───────────────────────────────────────────────────────────

test('test-count: counts vitest-api, vitest-unit, cypress, and rest-assured tests accurately', () => {
  const jsTests = `
    it('one', () => {})
    test.only('two', () => {})
    specify('three', () => {})
  `
  assert.equal(countTests('vitest-api', jsTests), 2)
  assert.equal(countTests('vitest-unit', jsTests), 2)
  assert.equal(countTests('cypress', jsTests), 3)

  const javaTests = `
    class T {
      @Test void a() {}
      @ParameterizedTest void b() {}
      @Disabled @Test void c() {}
    }
  `
  assert.equal(countTests('rest-assured', javaTests), 2)
})

// ── Gate 2 regression tests ───────────────────────────────────────────────────

test('cypress status-only-success: does not false-positive when cy.visit() is chained with .should()', () => {
  const src = `
    describe('Auth seeding + chained visit', () => {
      it('seeds session then asserts on chained cy.visit', () => {
        cy.request('POST', '/api/login', { user: 'ada', pass: 'pw' })
        cy.visit('/dashboard').contains('Welcome, Ada').should('be.visible')
      })
    })
  `
  const out = parseCypressDetailed(src, 'chained-visit.cy.ts')
  const statusOnly = out.issues.filter(i => i.rule === 'status-only-success')
  assert.deepEqual(statusOnly, [])
})

test('rest-assured extractRestAssuredEndpoints: ignores Map.get() in header/body before .when().post()', () => {
  const javaSrc = `
    import io.restassured.RestAssured;
    import org.junit.jupiter.api.Test;
    import static io.restassured.RestAssured.given;

    class OrderSecurityTest {
      @Test
      void rejectsOtherUserOrderCreation() {
        given()
          .header("Authorization", "Bearer " + tokens.get("otherUser"))
          .body(payloads.get("order"))
        .when()
          .post("/orders")
        .then()
          .statusCode(403);
      }
    }
  `
  const eps = extractRestAssuredEndpoints(javaSrc, 'OrderSecurityTest.java')
  assert.equal(eps.length, 1)
  assert.equal(eps[0].verb, 'POST')
  assert.equal(eps[0].path, '/orders')
  assert.equal(eps[0].status, 403)
  assert.deepEqual(eps[0].kinds, ['cross-user'])
})

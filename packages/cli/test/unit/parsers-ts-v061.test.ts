import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { builtinModules, createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { parse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import { analyzeDirectory } from '../../src/analyzer.js'
import { parseCypressDetailed } from '../../src/parsers/cypress.js'
import { extractPlaywrightEndpoints } from '../../src/parsers/playwright-api.js'
import { parsePlaywright, parsePlaywrightDetailed } from '../../src/parsers/playwright.js'
import {
  getTestTitle,
  isExpectAssertionCall,
  isSkippedTestCall,
  isTestCall,
  numericArrayLiteral,
  referencesIdentifier,
  unwrapExpectChain,
  unwrapExpectPropertyAssertion,
} from '../../src/parsers/ts-ast-utils.js'
import { buildTsProjectIndex, type TsProjectIndex } from '../../src/parsers/ts-project.js'
import { extractVitestEndpoints, parseVitestApi } from '../../src/parsers/vitest-api.js'
import { countTests } from '../../src/test-count.js'
import { cliRoot } from './helpers.js'

const firstStmtExpr = (src: string): TSESTree.Node => {
  const ast = parse(src, { loc: true, range: true })
  const stmt = ast.body[0]
  assert.equal(stmt.type, 'ExpressionStatement')
  return stmt.expression
}

// ── ts-ast-utils.ts purity & helper contracts ────────────────────────────────

test('ts-ast-utils and http-status-match bundle cleanly for browser with zero Node built-ins or ts-project', async () => {
  const cliReq = createRequire(path.join(cliRoot, 'package.json'))
  const tsxReq = createRequire(cliReq.resolve('tsx/package.json'))
  const esbuild = tsxReq('esbuild') as {
    build: (opts: Record<string, unknown>) => Promise<{ outputFiles: Array<{ path: string; text: string }> }>
  }
  const builtins = new Set(builtinModules.flatMap(m => [m, `node:${m}`]))
  const res = await esbuild.build({
    entryPoints: [
      path.join(cliRoot, 'src/parsers/ts-ast-utils.ts'),
      path.join(cliRoot, 'src/parsers/http-status-match.ts'),
    ],
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'esm',
    platform: 'browser',
    external: ['@typescript-eslint/typescript-estree'],
    plugins: [{
      name: 'forbid-node-builtins-and-ts-project',
      setup(build: { onResolve: (opts: { filter: RegExp }, cb: (args: { path: string }) => unknown) => void }) {
        build.onResolve({ filter: /.*/ }, args => {
          if (builtins.has(args.path)) {
            return { errors: [{ text: `Forbidden Node built-in import in browser-safe module: ${args.path}` }] }
          }
          if (/(?:^|[\\/])ts-project(?:\.[jt]s)?$/.test(args.path)) {
            return { errors: [{ text: `Forbidden ts-project import in browser-safe module: ${args.path}` }] }
          }
          return null
        })
      },
    }],
  })
  assert.equal(res.outputFiles.length, 2)
})

test('ts-ast-utils: test calls, skip calls, titles, numeric arrays, expect chains, and AST identifier matching', () => {
  // Active vs skipped calls
  for (const code of [
    "test('a', () => {})",
    "it('a', () => {})",
    "specify('a', () => {})",
    "test.only('a', () => {})",
    "test.slow('a', () => {})",
    "test.fail('a', () => {})",
    "it.concurrent('a', () => {})",
    "test.each([1, 2])('a %i', () => {})",
    "it.only.each([1])('a %i', () => {})",
    "test.each`a\n${1}`('row $a', () => {})",
  ]) {
    const node = firstStmtExpr(code)
    assert.equal(isTestCall(node), true, `expected active test call: ${code}`)
    assert.equal(isSkippedTestCall(node), false, `expected non-skipped: ${code}`)
  }

  for (const code of [
    "test.skip('a', () => {})",
    "it.skip('a', () => {})",
    "specify.skip('a', () => {})",
    "test.fixme('a', () => {})",
    "it.todo('a')",
    "test.skip.each([1])('a %i', () => {})",
  ]) {
    const node = firstStmtExpr(code)
    assert.equal(isTestCall(node), false, `expected skipped excluded from isTestCall: ${code}`)
    assert.equal(isSkippedTestCall(node), true, `expected isSkippedTestCall: ${code}`)
  }

  // Non-test Playwright/Vitest hooks
  for (const code of ["test.describe('g', () => {})", "test.step('s', () => {})", "test.beforeEach(() => {})"]) {
    const node = firstStmtExpr(code)
    assert.equal(isTestCall(node), false, code)
    assert.equal(isSkippedTestCall(node), false, code)
  }

  // Titles: string literal, static template, interpolated template
  assert.equal(getTestTitle((firstStmtExpr("test('hello', () => {})") as TSESTree.CallExpression).arguments[0]), 'hello')
  assert.equal(getTestTitle((firstStmtExpr('test(`static title`, () => {})') as TSESTree.CallExpression).arguments[0]), 'static title')
  const interp = getTestTitle((firstStmtExpr('test(`gets order ${id}`, () => {})') as TSESTree.CallExpression).arguments[0])
  assert.ok(interp && interp.includes('gets order'), `expected interpolated title, got: ${interp}`)

  // numericArrayLiteral with `as const`
  assert.deepEqual(numericArrayLiteral(firstStmtExpr('[403, 404] as const')), [403, 404])
  assert.deepEqual(numericArrayLiteral(firstStmtExpr('[401 as const, 403]')), [401, 403])
  assert.equal(numericArrayLiteral(firstStmtExpr('[] as const')), null)

  // unwrapExpectChain parity & soft
  const singleNot = unwrapExpectChain((firstStmtExpr('expect(x).not.toBe(1)') as TSESTree.CallExpression).callee)
  assert.equal(singleNot?.negated, true)
  const doubleNot = unwrapExpectChain((firstStmtExpr('expect(x).not.not.toBe(1)') as TSESTree.CallExpression).callee)
  assert.equal(doubleNot?.negated, false)
  const tripleNot = unwrapExpectChain((firstStmtExpr('expect(x).not.not.not.toBe(1)') as TSESTree.CallExpression).callee)
  assert.equal(tripleNot?.negated, true)
  const soft = unwrapExpectChain((firstStmtExpr('expect.soft(x).toBe(1)') as TSESTree.CallExpression).callee)
  assert.equal(soft?.negated, false)
  assert.equal(soft?.subject.type, 'Identifier')

  // Deep chain bounded safely
  const deep = unwrapExpectChain((firstStmtExpr(`expect(x)${'.not'.repeat(30)}.toBe(1)`) as TSESTree.CallExpression).callee)
  assert.equal(deep, null)

  // referencesIdentifier handles $res / res$ without regex boundary bugs
  assert.equal(referencesIdentifier(firstStmtExpr('$res.status()'), '$res'), true)
  assert.equal(referencesIdentifier(firstStmtExpr('res$.status()'), 'res$'), true)
  assert.equal(referencesIdentifier(firstStmtExpr('$res2.status()'), '$res'), false)
  assert.equal(referencesIdentifier(firstStmtExpr('other.$res'), '$res'), false)
  assert.equal(referencesIdentifier(firstStmtExpr('({ $res: 1 })'), '$res'), false)
  assert.equal(referencesIdentifier(firstStmtExpr('({ $res })'), '$res'), true)
  assert.equal(referencesIdentifier(firstStmtExpr('other[$res]'), '$res'), true)
  assert.equal(referencesIdentifier(firstStmtExpr("'$res'"), '$res'), false)
})

// ── Test modifiers, template titles, and skip/fixme/todo exclusions ──────────

test('modifiers & template titles: Playwright detects .only/.slow/.fail/.concurrent/.each and template titles, excludes .skip/.fixme/.todo', () => {
  const src = `
    import { test, expect } from '@playwright/test'
    test.only('empty only', async ({ page }) => { await page.goto('/a') })
    test.slow('empty slow', async ({ page }) => { await page.goto('/b') })
    test.fail('empty fail', async ({ page }) => { await page.goto('/c') })
    test.concurrent('empty concurrent', async ({ page }) => { await page.goto('/d') })
    test.each([1, 2])('empty each %i', async ({ page }) => { await page.goto('/e') })
    test(\`empty template \${1}\`, async ({ page }) => { await page.goto('/f') })
    test.skip('skipped empty', async ({ page }) => { await page.goto('/g') })
    test.fixme('fixme empty', async ({ page }) => { await page.goto('/h') })
    test.todo('todo later')
  `
  const out = parsePlaywrightDetailed(src, 'mods.spec.ts')
  const noAssert = out.issues.filter(i => i.rule === 'no-assertion')
  assert.equal(noAssert.length, 6, `expected 6 active empty tests, got: ${noAssert.map(i => i.message).join(' | ')}`)
  assert.equal(out.testCount, 6)
  assert.equal(countTests('playwright', src), 6)

  // overmocked-e2e on test.only
  const mockSrc = `
    import { test, expect } from '@playwright/test'
    test.only('sole mock', async ({ page }) => {
      await page.route('**/api/u', route => route.fulfill({ status: 200, json: [] }))
      await page.goto('/u')
      await expect(page.getByText('U')).toBeVisible()
    })
  `
  assert.ok(parsePlaywright(mockSrc, 'mock.spec.ts').some(i => i.rule === 'overmocked-e2e'))

  // extractPlaywrightEndpoints with template title and test.only, skipping test.skip
  const epSrc = `
    import { test, expect } from '@playwright/test'
    test.only(\`fetches item \${id}\`, async ({ request }) => {
      const res = await request.get('/items/1')
      expect(res.status()).toBe(200)
    })
    test.skip('skipped endpoint', async ({ request }) => {
      const res = await request.get('/ignored')
      expect(res.status()).toBe(200)
    })
  `
  const eps = extractPlaywrightEndpoints(epSrc, 'ep.spec.ts')
  assert.equal(eps.length, 1)
  assert.equal(eps[0].path, '/items/1')
  assert.equal(eps[0].status, 200)
})

test('skip exclusions: Cypress it.skip and Vitest it.skip/fixme/todo excluded from no-assertion and test counts', () => {
  const cySrc = `
    describe('cy', () => {
      it.skip('skipped empty', () => { cy.visit('/') })
      it.todo('later')
      it.fixme('broken')
      it.only('active empty', () => { cy.visit('/') })
      it.each([1])('active each %i', () => { cy.visit('/') })
    })
  `
  const cyOut = parseCypressDetailed(cySrc, 'skip.cy.ts')
  assert.equal(cyOut.issues.filter(i => i.rule === 'no-assertion').length, 2)
  assert.equal(cyOut.testCount, 2)
  assert.equal(countTests('cypress', cySrc), 2)

  const vSrc = `
    import { it, test } from 'vitest'
    it.skip('skipped', () => {})
    test.todo('todo')
    it.fixme('fixme')
    it.concurrent('active concurrent', () => {})
    test.each([1, 2])('active each %i', () => {})
  `
  const vOut = parseVitestApi(vSrc, 'skip.test.ts', 'unit')
  assert.equal(vOut.issues.filter(i => i.rule === 'no-assertion').length, 2)
  assert.equal(vOut.testCount, 2)
  assert.equal(countTests('vitest-api', vSrc), 2)
})

// ── $res / res$ identifier matching ──────────────────────────────────────────

test('AST identifier matching: $res and res$ bind cleanly in Playwright and Vitest without matching substrings', () => {
  const pwSrc = `
    import { test, expect } from '@playwright/test'
    test('dollar vars', async ({ request }) => {
      const $res = await request.get('/first')
      const res$ = await request.post('/second')
      const other = { $res: 999 }
      expect(other.$res).toBe(999)
      expect($res.status()).toBe(401)
      expect([403, 404] as const).toContain(res$.status())
    })
  `
  const pwEps = extractPlaywrightEndpoints(pwSrc, 'dollar.spec.ts')
  assert.deepEqual(pwEps.map(e => [e.path, e.status]), [
    ['/first', 401],
    ['/second', 403],
  ])

  const vSrc = `
    import { it, expect } from 'vitest'
    it('dollar vars', async () => {
      const $res = await fetch('/first')
      const res$ = await fetch('/second', { method: 'DELETE' })
      expect($res.status).toBe(401)
      expect(res$.status).toBeOneOf([403, 404] as const)
    })
  `
  const vEps = extractVitestEndpoints(vSrc, 'dollar.api.test.ts')
  assert.deepEqual(vEps.map(e => [e.path, e.status]), [
    ['/first', 401],
    ['/second', 403],
  ])
})

// ── Bare expect() without matcher ────────────────────────────────────────────

test('no-assertion: bare expect(res.status()) and expect.soft(...) without matcher fail, valid matchers pass', () => {
  const src = `
    import { test, expect } from '@playwright/test'
    test('bare expect', async ({ request }) => {
      const res = await request.get('/a')
      expect(res.status())
    })
    test('bare expect soft', async ({ request }) => {
      const res = await request.get('/b')
      expect.soft(res.status())
    })
    test('bare expect poll', async ({ request }) => {
      const res = await request.get('/c')
      expect.poll(() => res.status())
    })
    test('valid expect', async ({ request }) => {
      const res = await request.get('/d')
      expect(res.status()).toBe(200)
    })
    test('valid expect assertions count', async () => {
      expect.assertions(1)
    })
  `
  const noAssert = parsePlaywright(src, 'bare.spec.ts').filter(i => i.rule === 'no-assertion')
  assert.equal(noAssert.length, 3, noAssert.map(i => i.message).join(' | '))
  assert.match(noAssert[0].message, /bare expect/)
  assert.match(noAssert[1].message, /bare expect soft/)
  assert.match(noAssert[2].message, /bare expect poll/)
})

// ── tautological-assertion: Chai/Cypress, soft, .not.not parity ──────────────

test('tautological-assertion: Chai matchers, expect.soft, and .not.not parity', () => {
  const src = `
    import { test, expect } from '@playwright/test'
    test('tautologies', () => {
      expect(1).to.eq(1)
      expect(1).to.equal(1)
      expect(1).to.deep.equal(1)
      expect(true).to.be.true
      expect(false).to.be.false
      expect(false).to.not.be.true
      expect(true).to.not.be.false
      expect.soft(1).toBe(1)
      expect(1).not.not.toBe(1)
      expect(true).to.not.not.be.true
      // non-tautologies:
      expect(1).not.not.toBe(2)
      expect(value).to.be.true
      expect(value).to.eq(1)
      expect(false).to.be.true
      expect(1).to.not.eq(1)
    })
  `
  const hits = parsePlaywright(src, 'taut.spec.ts').filter(i => i.rule === 'tautological-assertion')
  assert.deepEqual(hits.map(i => i.line), [4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
})

// ── vacuous-loop-assertion: empty literals & Cypress specify parity ──────────

test('vacuous-loop-assertion: empty array/object literals do NOT bypass; Cypress it() and specify() match', () => {
  const pwSrc = `
    import { test, expect } from '@playwright/test'
    test('empty const array', () => {
      const items = []
      for (const item of items) {
        expect(item.id).toBe(1)
      }
    })
    test('inline empty array', () => {
      for (const item of []) {
        expect(item).toBe(1)
      }
    })
    test('empty const object', () => {
      const map = {}
      for (const [k] of Object.entries(map)) {
        expect(k).toBe('a')
      }
    })
    test('non-empty literal ok', () => {
      const items = ['a', 'b']
      for (const item of items) {
        expect(item).toBeTruthy()
      }
    })
  `
  const pwVac = parsePlaywright(pwSrc, 'vac.spec.ts').filter(i => i.rule === 'vacuous-loop-assertion')
  assert.equal(pwVac.length, 3, pwVac.map(i => i.line).join(','))

  const cySrc = `
    describe('cy loops', () => {
      it('it empty loop', () => {
        const items = []
        for (const item of items) {
          cy.get(item).should('be.visible')
        }
      })
      specify('specify empty loop', () => {
        const items = []
        for (const item of items) {
          expect(item).to.eq(1)
        }
      })
      specify('specify non-empty ok', () => {
        const items = ['a']
        for (const item of items) {
          expect(item).to.eq('a')
        }
      })
    })
  `
  const cyVac = parseCypressDetailed(cySrc, 'vac.cy.ts').issues.filter(i => i.rule === 'vacuous-loop-assertion')
  assert.equal(cyVac.length, 2, cyVac.map(i => `${i.line}:${i.message}`).join(' | '))
})

// ── cypress.ts: .its('body') without .should(...) ────────────────────────────

test('cypress: .its("body") without .should(...) does NOT satisfy body assertion', () => {
  const src = `
    describe('cy body', () => {
      it('its body without should', () => {
        cy.request('GET', '/api/orders').its('body')
      })
      it('its body with should', () => {
        cy.request('GET', '/api/orders').its('body').should('have.length.gt', 0)
      })
    })
  `
  const hits = parseCypressDetailed(src, 'body.cy.ts').issues.filter(i => i.rule === 'status-only-success')
  assert.equal(hits.length, 1)
  assert.match(hits[0].message, /its body without should/)
})

// ── vitest-api.ts: same-line tests, let assignment, isolated catch(err) ──────

test('vitest-api: same-line tests do not collide; let reassignment binds; catch(err) does not bleed', () => {
  const sameLine = "import request from 'supertest'\nimport { it } from 'vitest'\nit('a', async () => { await request(app).get('/a').expect(200) }); it('b', () => {})"
  const slOut = parseVitestApi(sameLine, 'same.api.test.ts', 'api')
  const slNoAssert = slOut.issues.filter(i => i.rule === 'no-assertion')
  assert.equal(slNoAssert.length, 1)
  assert.match(slNoAssert[0].message, /"b"/)

  const reassignSrc = `
    import { it, expect } from 'vitest'
    it('reassigned fetch', async () => {
      let res
      res = await fetch('/orders/99')
      expect(res.status).toBe(404)
    })
  `
  const rEps = extractVitestEndpoints(reassignSrc, 'reassign.api.test.ts')
  assert.equal(rEps.length, 1)
  assert.equal(rEps[0].status, 404)

  const catchBleedSrc = `
    import axios from 'axios'
    import { it, expect } from 'vitest'
    it('two calls in one try do not share catch status', async () => {
      try {
        await axios.get('/setup')
        await axios.post('/orders', { bad: true })
      } catch (err) {
        expect(err.response?.status).toBe(422)
      }
    })
    it('separate try blocks reusing err name stay isolated', async () => {
      try {
        await axios.get('/first')
      } catch (err) {
        expect(err.response?.status).toBe(401)
      }
      try {
        await axios.post('/second')
      } catch (err) {
        expect(err.response?.status).toBe(422)
      }
    })
  `
  const cEps = extractVitestEndpoints(catchBleedSrc, 'catch.api.test.ts')
  assert.deepEqual(cEps.map(e => [e.path, e.status]), [
    ['/setup', null],
    ['/orders', null],
    ['/first', 401],
    ['/second', 422],
  ])
})

// ── ts-project.ts & analyzer.ts: getParsed reuse, eviction, diamond DAG, Cypress/Vitest PO wiring

test('ts-project: retains only candidate ASTs when retainAstFor is set; diamond DAG memoizes fast', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-tsidx-'))
  try {
    const specPath = path.join(dir, 'a.spec.ts')
    const helperPath = path.join(dir, 'helper.ts')
    await writeFile(specPath, "import { test, expect } from '@playwright/test'\ntest('ok', () => { expect(1).toBe(1) })")
    await writeFile(helperPath, 'export function h() { return 1 }')

    const idx = await buildTsProjectIndex([specPath, helperPath], {
      retainAstFor: new Set([specPath]),
    })
    assert.ok(idx.getParsed?.(specPath), 'candidate spec AST must be retained')
    assert.equal(idx.getParsed?.(helperPath), undefined, 'non-candidate helper AST must be evicted')

    // Diamond DAG: 6 layers, branching factor 8 (8^6 = 262,144+ paths without memoization)
    const dagFiles: string[] = []
    for (let layer = 0; layer <= 5; layer++) {
      const f = path.join(dir, `dag-${layer}.ts`)
      const lines: string[] = []
      const width = 8
      for (let i = 0; i < width; i++) {
        if (layer === 5) {
          lines.push(`export function fn_${layer}_${i}() { return ${i} }`)
        } else {
          const calls = Array.from({ length: width }, (_, j) => `fn_${layer + 1}_${j}()`).join('; ')
          lines.push(`export function fn_${layer}_${i}() { ${calls} }`)
        }
      }
      await writeFile(f, lines.join('\n'))
      dagFiles.push(f)
    }
    const dagIdx = await buildTsProjectIndex(dagFiles, { maxDepth: 6 })
    const start = performance.now()
    assert.equal(dagIdx.asserts(null, 'fn_0_0'), 'no')
    const elapsedMs = performance.now() - start
    assert.ok(elapsedMs < 500, `expected memoized diamond DAG lookup < 500ms, took ${elapsedMs.toFixed(1)}ms`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parsers reuse tsIndex.getParsed() for Playwright, Cypress, and Vitest', () => {
  const pwSrc = "import { test, expect } from '@playwright/test'\ntest('ok', () => { expect(1).toBe(1) })"
  const cySrc = "it('ok', () => { cy.get('h1').should('be.visible') })"
  const vSrc = "import { it, expect } from 'vitest'\nit('ok', () => { expect(1).toBe(1) })"

  const makeSpy = (src: string, filePath: string): { idx: TsProjectIndex; getHits: () => number } => {
    const ast = parse(src, { loc: true, range: true })
    let hits = 0
    return {
      idx: {
        classes: new Set(),
        asserts: () => 'unknown',
        assertsBody: () => 'unknown',
        getParsed: (p: string) => {
          if (p === filePath) { hits++; return ast }
          return undefined
        },
      },
      getHits: () => hits,
    }
  }

  const pwSpy = makeSpy(pwSrc, 'a.spec.ts')
  parsePlaywrightDetailed(pwSrc, 'a.spec.ts', pwSpy.idx)
  assert.equal(pwSpy.getHits(), 1)

  const cySpy = makeSpy(cySrc, 'a.cy.ts')
  parseCypressDetailed(cySrc, 'a.cy.ts', cySpy.idx)
  assert.equal(cySpy.getHits(), 1)

  const vSpy = makeSpy(vSrc, 'a.api.test.ts')
  parseVitestApi(vSrc, 'a.api.test.ts', 'api', vSpy.idx)
  assert.equal(vSpy.getHits(), 1)
})

test('analyzer wires tsIndex to Cypress and Vitest cross-file page objects/helpers', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-tswire-'))
  try {
    await mkdir(path.join(dir, 'support'), { recursive: true })
    await writeFile(path.join(dir, 'support/OrderPage.ts'), `
      export class OrderPage {
        assertReady() { cy.get('h1').should('be.visible') }
        verifyNoop() { cy.get('h1') }
        submit() { cy.get('button').click() }
      }
      export function checkResponse(res: { status: number }) {
        expect(res.status).toBe(200)
      }
      export function verifyEmpty() {
        return 1
      }
    `)
    await writeFile(path.join(dir, 'orders.cy.ts'), `
      import { OrderPage } from './support/OrderPage.js'
      describe('orders', () => {
        it('real asserting helper passes', () => {
          const op = new OrderPage()
          op.submit()
          op.assertReady()
        })
        it('noop verify helper flagged', () => {
          const op = new OrderPage()
          op.verifyNoop()
        })
      })
    `)
    await writeFile(path.join(dir, 'orders.api.test.ts'), `
      import { it } from 'vitest'
      import { checkResponse, verifyEmpty } from './support/OrderPage.js'
      it('real helper passes', async () => {
        const res = await fetch('/orders')
        checkResponse(res)
      })
      it('noop helper flagged', async () => {
        await fetch('/orders')
        verifyEmpty()
      })
    `)

    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const cyNoAssert = out.results.find(r => r.file.endsWith('orders.cy.ts'))!.issues.filter(i => i.rule === 'no-assertion')
    assert.equal(cyNoAssert.length, 1, cyNoAssert.map(i => i.message).join(' | '))
    assert.match(cyNoAssert[0].message, /noop verify helper flagged/)

    const vNoAssert = out.results.find(r => r.file.endsWith('orders.api.test.ts'))!.issues.filter(i => i.rule === 'no-assertion')
    assert.equal(vNoAssert.length, 1, vNoAssert.map(i => i.message).join(' | '))
    assert.match(vNoAssert[0].message, /noop helper flagged/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── Review Round 1 regressions ───────────────────────────────────────────────

test('Review R1 #1: unwrapExpectChain supports expect.poll(...) and ts-project sets directBodyAssert', async () => {
  const pollExpr = (firstStmtExpr('expect.poll(() => res.body).toEqual({ ok: true })') as TSESTree.CallExpression).callee
  const chain = unwrapExpectChain(pollExpr)
  assert.ok(chain, 'expect.poll(...) must unwrap cleanly')
  assert.equal(chain.negated, false)
  assert.equal(chain.subject.type, 'ArrowFunctionExpression')

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-poll-'))
  try {
    const helperPath = path.join(dir, 'helper.ts')
    await writeFile(helperPath, `
      export async function verifyPolledBody(res: { body: unknown }) {
        await expect.poll(() => res.body).toEqual({ ok: true })
      }
    `)
    const idx = await buildTsProjectIndex([helperPath])
    assert.equal(idx.asserts(null, 'verifyPolledBody'), 'yes')
    assert.equal(idx.assertsBody(null, 'verifyPolledBody'), 'yes')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Review R1 #2: collectScopeLiteralBindings does not leak literals from skipped tests, describe.skip, or hooks', () => {
  const src = `
    import { test, expect } from '@playwright/test'
    test.skip('skipped', () => {
      const fromSkipped = [1, 2]
      expect(fromSkipped.length).toBe(2)
    })
    test.beforeEach(() => {
      const fromHook = [3, 4]
      expect(fromHook.length).toBe(2)
    })
    test.describe.skip('skipped group', () => {
      const fromSkippedDescribe = [5, 6]
      test('inner', () => { expect(fromSkippedDescribe.length).toBe(2) })
    })
    test.describe('active group', () => {
      const fromActiveDescribe = ['a', 'b']
      test('uses active describe const', () => {
        for (const item of fromActiveDescribe) {
          expect(item).toBe('a')
        }
      })
    })
    test('does not inherit from skipped or hook', () => {
      for (const a of fromSkipped) {
        expect(a).toBe(1)
      }
      for (const b of fromHook) {
        expect(b).toBe(3)
      }
      for (const c of fromSkippedDescribe) {
        expect(c).toBe(5)
      }
    })
  `
  const vac = parsePlaywright(src, 'scope-leak.spec.ts').filter(i => i.rule === 'vacuous-loop-assertion')
  assert.equal(vac.length, 3, `expected 3 vacuous loops from leaked names, got: ${vac.map(i => i.line).join(',')}`)
})

test('Review R1 #3: isExpectAssertionCall rejects bare expect(...) consistently in no-assertion, cypress, and ts-project', async () => {
  assert.equal(isExpectAssertionCall(firstStmtExpr('expect(res.status)')), false)
  assert.equal(isExpectAssertionCall(firstStmtExpr('expect.soft(res.status)')), false)
  assert.equal(isExpectAssertionCall(firstStmtExpr('expect.poll(() => res.body)')), false)
  assert.equal(isExpectAssertionCall(firstStmtExpr('expect(res.status).toBe(200)')), true)
  assert.equal(isExpectAssertionCall(firstStmtExpr('expect.poll(() => res.body).toEqual({})')), true)
  assert.equal(isExpectAssertionCall(firstStmtExpr('expect.assertions(1)')), true)

  const cySrc = `
    describe('bare expect in cypress', () => {
      it('bare expect fails', () => {
        cy.request({ method: 'GET', url: '/api/items', failOnStatusCode: false }).then((res) => {
          expect(res.status)
        })
      })
      it('chained expect passes', () => {
        cy.request({ method: 'GET', url: '/api/items', failOnStatusCode: false }).then((res) => {
          expect(res.status).to.eq(200)
        })
      })
    })
  `
  const cyNoAssert = parseCypressDetailed(cySrc, 'bare-expect.cy.ts').issues.filter(i => i.rule === 'no-assertion')
  assert.equal(cyNoAssert.length, 1, cyNoAssert.map(i => i.message).join(' | '))
  assert.match(cyNoAssert[0].message, /bare expect fails/)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-bare-helper-'))
  try {
    const helperPath = path.join(dir, 'helper.ts')
    await writeFile(helperPath, `
      export function bareExpectHelper(res: { status: number }) {
        expect(res.status)
      }
      export function bareExpectSoftHelper(res: { status: number }) {
        expect.soft(res.status)
      }
      export function realExpectHelper(res: { status: number }) {
        expect(res.status).toBe(200)
      }
    `)
    const idx = await buildTsProjectIndex([helperPath])
    assert.equal(idx.asserts(null, 'bareExpectHelper'), 'no')
    assert.equal(idx.assertsBody(null, 'bareExpectHelper'), 'no')
    assert.equal(idx.asserts(null, 'bareExpectSoftHelper'), 'no')
    assert.equal(idx.asserts(null, 'realExpectHelper'), 'yes')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Review R1 #4: unwrapExpectChain does not cross Chai subject-changing calls (no tautological FP)', () => {
  const propCall = (firstStmtExpr("expect(obj).to.have.property('self').to.equal(obj)") as TSESTree.CallExpression).callee
  assert.equal(unwrapExpectChain(propCall), null, 'must not step through .property("self")')

  const src = `
    import { test, expect } from '@playwright/test'
    test('chai subject change is not tautological', () => {
      expect(obj).to.have.property('self').to.equal(obj)
      expect(obj).to.have.nested.property('a.b').to.eq(obj)
      // genuine tautology still caught:
      expect(obj).to.equal(obj)
    })
  `
  const taut = parsePlaywright(src, 'chai-chain.spec.ts').filter(i => i.rule === 'tautological-assertion')
  assert.deepEqual(taut.map(i => i.line), [7])
})

// ── Review Round 2 regression: Chai property assertions ──────────────────────

test('Review R2: Chai property assertions satisfy no-assertion, cypress, and ts-project while bare/incomplete expect stays rejected', async () => {
  assert.ok(unwrapExpectPropertyAssertion(firstStmtExpr('expect(res.body.ok).to.be.true')))
  assert.ok(unwrapExpectPropertyAssertion(firstStmtExpr('expect(items).to.be.empty')))
  assert.ok(unwrapExpectPropertyAssertion(firstStmtExpr('expect(user).to.exist')))
  assert.ok(unwrapExpectPropertyAssertion(firstStmtExpr('expect(err).to.be.null')))
  assert.ok(unwrapExpectPropertyAssertion(firstStmtExpr('expect(val).to.be.undefined')))
  assert.equal(unwrapExpectPropertyAssertion(firstStmtExpr('expect(res.status).to')), null)
  assert.equal(unwrapExpectPropertyAssertion(firstStmtExpr('expect(res.status).to.be')), null)
  assert.equal(unwrapExpectPropertyAssertion(firstStmtExpr('expect(res.status)')), null)

  const cySrc = `
    describe('chai property assertions', () => {
      it('to.be.true passes', () => {
        cy.request({ method: 'GET', url: '/api/items', failOnStatusCode: false }).then((res) => {
          expect(res.body.ok).to.be.true
        })
      })
      it('to.exist passes', () => {
        cy.request({ method: 'GET', url: '/api/user', failOnStatusCode: false }).then((res) => {
          expect(res.body.user).to.exist
        })
      })
      it('to.be.empty passes', () => {
        cy.request({ method: 'GET', url: '/api/empty', failOnStatusCode: false }).then((res) => {
          expect(res.body.items).to.be.empty
        })
      })
      it('bare expect fails', () => {
        cy.request({ method: 'GET', url: '/api/bare', failOnStatusCode: false }).then((res) => {
          expect(res.body)
        })
      })
      it('incomplete expect.to fails', () => {
        cy.request({ method: 'GET', url: '/api/inc', failOnStatusCode: false }).then((res) => {
          expect(res.status).to
        })
      })
    })
  `
  const cyNoAssert = parseCypressDetailed(cySrc, 'chai-props.cy.ts').issues.filter(i => i.rule === 'no-assertion')
  assert.equal(cyNoAssert.length, 2, cyNoAssert.map(i => i.message).join(' | '))
  assert.match(cyNoAssert[0].message, /bare expect fails/)
  assert.match(cyNoAssert[1].message, /incomplete expect\.to fails/)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-chai-prop-'))
  try {
    const helperPath = path.join(dir, 'helper.ts')
    await writeFile(helperPath, `
      export function checkOk(res: { body: { ok: boolean } }) {
        expect(res.body.ok).to.be.true
      }
      export function checkStatusProp(res: { status: number }) {
        expect(res.status).to.be.finite
      }
      export function incompleteExpect(res: { status: number }) {
        expect(res.status).to
      }
    `)
    const idx = await buildTsProjectIndex([helperPath])
    assert.equal(idx.asserts(null, 'checkOk'), 'yes')
    assert.equal(idx.assertsBody(null, 'checkOk'), 'yes')
    assert.equal(idx.asserts(null, 'checkStatusProp'), 'yes')
    assert.equal(idx.assertsBody(null, 'checkStatusProp'), 'no')
    assert.equal(idx.asserts(null, 'incompleteExpect'), 'no')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const vSrc = `
    import { it, expect } from 'vitest'
    it('chai property ok', () => {
      const res = { body: { ok: true } }
      expect(res.body.ok).to.be.true
    })
    it('incomplete expect.to', () => {
      const res = { status: 200 }
      expect(res.status).to
    })
  `
  const vNoAssert = parseVitestApi(vSrc, 'chai-props.test.ts', 'unit').issues.filter(i => i.rule === 'no-assertion')
  assert.equal(vNoAssert.length, 1, vNoAssert.map(i => i.message).join(' | '))
  assert.match(vNoAssert[0].message, /incomplete expect\.to/)
})

// ── Wave B (v0.6.1 hardening): P0 #1, P0 #2, P0 #4 (Cypress), P1 TS/Cypress ─

test('Wave B P0 #1: reused res variable does not steal status across reassignments or test.step blocks; Playwright supports AssignmentExpression', () => {
  const pwReassign = `
    import { test, expect } from '@playwright/test'
    test('reused res sequential', async ({ request }) => {
      let res = await request.get('/orders')
      expect(res.status()).toBe(401)
      res = await request.delete('/orders/1')
      expect(res.status()).toBe(200)
    })
  `
  const pwReassignEps = extractPlaywrightEndpoints(pwReassign, 'pw-reuse.spec.ts')
  assert.deepEqual(
    pwReassignEps.map(e => [e.verb, e.path, e.status, e.kinds]),
    [
      ['GET', '/orders', 401, ['unauth']],
      ['DELETE', '/orders/1', 200, ['happy']],
    ]
  )

  const pwSteps = `
    import { test, expect } from '@playwright/test'
    test('two steps declaring const res', async ({ request }) => {
      await test.step('unauth read', async () => {
        const res = await request.get('/orders')
        expect(res.status()).toBe(401)
      })
      await test.step('ok delete', async () => {
        const res = await request.delete('/orders/1')
        expect(res.status()).toBe(200)
      })
    })
  `
  const pwStepEps = extractPlaywrightEndpoints(pwSteps, 'pw-steps.spec.ts')
  assert.deepEqual(
    pwStepEps.map(e => [e.verb, e.path, e.status, e.kinds]),
    [
      ['GET', '/orders', 401, ['unauth']],
      ['DELETE', '/orders/1', 200, ['happy']],
    ]
  )

  const pwStepAssign = `
    import { test, expect } from '@playwright/test'
    test('let res assigned in test.step', async ({ request }) => {
      let res
      await test.step('call orders', async () => {
        res = await request.get('/orders')
      })
      expect(res.status()).toBe(401)
    })
  `
  const pwStepAssignEps = extractPlaywrightEndpoints(pwStepAssign, 'pw-step-assign.spec.ts')
  assert.deepEqual(
    pwStepAssignEps.map(e => [e.verb, e.path, e.status, e.kinds]),
    [['GET', '/orders', 401, ['unauth']]]
  )

  const pwShadow = `
    import { test, expect } from '@playwright/test'
    test('inner const res shadows outer without cutting off outer later assert', async ({ request }) => {
      const res = await request.get('/outer')
      await test.step('inner', async () => {
        const res = await request.post('/inner')
        expect(res.status()).toBe(201)
      })
      expect(res.status()).toBe(401)
    })
  `
  const pwShadowEps = extractPlaywrightEndpoints(pwShadow, 'pw-shadow.spec.ts')
  assert.deepEqual(
    pwShadowEps.map(e => [e.verb, e.path, e.status]),
    [
      ['GET', '/outer', 401],
      ['POST', '/inner', 201],
    ]
  )

  const vReassign = `
    import { it, expect } from 'vitest'
    it('reused res sequential', async () => {
      let res = await fetch('/orders')
      expect(res.status).toBe(401)
      res = await fetch('/orders/1', { method: 'DELETE' })
      expect(res.status).toBe(200)
    })
    it('two block scopes declaring const res', async () => {
      {
        const res = await fetch('/alpha')
        expect(res.status).toBe(401)
      }
      {
        const res = await fetch('/beta', { method: 'DELETE' })
        expect(res.status).toBe(200)
      }
    })
  `
  const vEps = extractVitestEndpoints(vReassign, 'v-reuse.api.test.ts')
  assert.deepEqual(
    vEps.map(e => [e.verb, e.path, e.status, e.kinds]),
    [
      ['GET', '/orders', 401, ['unauth']],
      ['DELETE', '/orders/1', 200, ['happy']],
      ['GET', '/alpha', 401, ['unauth']],
      ['DELETE', '/beta', 200, ['happy']],
    ]
  )

  const pwDestructureWrite = `
    import { test, expect } from '@playwright/test'
    test('destructured reassignment ends previous res window', async ({ request }) => {
      let res = await request.get('/first')
      ;({ res } = { res: await request.get('/second') })
      expect(res.status()).toBe(401)
    })
  `
  const pwDestructureEps = extractPlaywrightEndpoints(pwDestructureWrite, 'pw-destruct.spec.ts')
  assert.deepEqual(
    pwDestructureEps.map(e => [e.path, e.status]),
    [
      ['/first', null],
      ['/second', null],
    ]
  )
})

test('Wave B P0 #2: concise arrow-function tests () => expr work across Playwright, Vitest/Supertest, and Cypress', () => {
  const pwSrc = `
    import { test } from '@playwright/test'
    test('no assert', ({ page }) => page.goto('/'))
  `
  const pwOut = parsePlaywrightDetailed(pwSrc, 'concise.spec.ts')
  assert.equal(pwOut.issues.filter(i => i.rule === 'no-assertion').length, 1)

  const vSrc = `
    import request from 'supertest'
    import { it } from 'vitest'
    it('lists users', () => request(app).get('/users').expect(200))
  `
  const vOut = parseVitestApi(vSrc, 'concise.api.test.ts', 'api')
  assert.deepEqual(
    vOut.endpoints.map(e => [e.verb, e.path, e.status]),
    [['GET', '/users', 200]]
  )
  assert.equal(vOut.issues.filter(i => i.rule === 'no-assertion').length, 0)

  const cySrc = `
    describe('concise cy', () => {
      it('visits', () => cy.visit('/'))
    })
  `
  const cyOut = parseCypressDetailed(cySrc, 'concise.cy.ts')
  assert.equal(cyOut.issues.filter(i => i.rule === 'no-assertion').length, 1)
})

test('Wave B P0 #4: Cypress oneOf uses normalizeHomogeneousStatusSet for mixed and [404, 403] sets', () => {
  const src = `
    describe('cy oneOf', () => {
      it('mixed 401 and 500 ignored', () => {
        cy.request({ method: 'GET', url: '/mixed', failOnStatusCode: false }).then((res) => {
          expect(res.status).to.be.oneOf([401, 500])
        })
      })
      it('chained mixed 401 and 500 ignored', () => {
        cy.request({ method: 'GET', url: '/mixed-chain', failOnStatusCode: false })
          .its('status')
          .should('be.oneOf', [401, 500])
      })
      it('404 and 403 normalize to 403', () => {
        cy.request({ method: 'GET', url: '/bola', failOnStatusCode: false }).then((res) => {
          expect(res.status).to.be.oneOf([404, 403])
        })
      })
      it('chained 404 and 403 normalize to 403', () => {
        cy.request({ method: 'GET', url: '/bola-chain', failOnStatusCode: false })
          .its('status')
          .should('be.oneOf', [404, 403])
      })
    })
  `
  const eps = parseCypressDetailed(src, 'oneof.cy.ts').endpoints
  assert.deepEqual(
    eps.map(e => [e.path, e.status]),
    [
      ['/mixed', null],
      ['/mixed-chain', null],
      ['/bola', 403],
      ['/bola-chain', 403],
    ]
  )
})

test('Wave B P1: bestEffortCode unwraps TS/optional/await wrappers; broad-status catches expect.poll and Cypress .and(); ts-project assert.equal checks first arg only', async () => {
  const pwSrc = `
    import { test, expect } from '@playwright/test'
    test('optional and awaited status', async ({ request }) => {
      const res = await request.get('/items')
      expect(res?.status()).toBe(200)
    })
    test('awaited call status', async ({ request }) => {
      const res = await request.get('/orders')
      expect(await res.status()).toBe(200)
    })
    test('non-null and as status', async ({ request }) => {
      const res = await request.get('/users')
      expect((res as any)!.status()).toBe(200)
    })
    test('poll broad status', async ({ request }) => {
      const res = await request.get('/poll')
      await expect.poll(() => res.status()).toBeLessThan(500)
    })
  `
  const pwOut = parsePlaywrightDetailed(pwSrc, 'p1.spec.ts')
  const statusOnly = pwOut.issues.filter(i => i.rule === 'status-only-success')
  assert.equal(statusOnly.length, 3, `expected 3 status-only-success hits, got: ${statusOnly.map(i => i.message).join(' | ')}`)
  const broad = pwOut.issues.filter(i => i.rule === 'broad-status-assertion')
  assert.equal(broad.length, 1, `expected broad-status-assertion on expect.poll, got: ${broad.map(i => i.message).join(' | ')}`)

  const cySrc = `
    describe('cy and broad status', () => {
      it('catches .and be.lt / be.below / be.lessThan', () => {
        cy.request('/a').its('status').should('be.a', 'number').and('be.lt', 500)
        cy.request('/b').its('status').should('be.a', 'number').and('be.below', 500)
        cy.request('/c').its('status').should('be.a', 'number').and('be.lessThan', 500)
      })
    })
  `
  const cyBroad = parseCypressDetailed(cySrc, 'and-broad.cy.ts').issues.filter(i => i.rule === 'broad-status-assertion')
  assert.deepEqual(cyBroad.map(i => i.line), [4, 5, 6])

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-assert-eq-'))
  try {
    const helperPath = path.join(dir, 'assert-helper.ts')
    await writeFile(helperPath, `
      import assert from 'node:assert/strict'
      export function checkStatusEqual(res: { status: number }) {
        assert.equal(res.status, 200)
      }
      export function checkStatusStrictEqual(res: { status: number }) {
        assert.strictEqual(res.status, 200)
      }
      export function checkStatusDeepEqual(res: { status: number }) {
        assert.deepEqual(res.status, 200)
      }
      export function checkBodyEqual(res: { body: { id: number } }) {
        assert.strictEqual(res.body.id, 1)
      }
    `)
    const idx = await buildTsProjectIndex([helperPath])
    assert.equal(idx.assertsBody(null, 'checkStatusEqual'), 'no')
    assert.equal(idx.assertsBody(null, 'checkStatusStrictEqual'), 'no')
    assert.equal(idx.assertsBody(null, 'checkStatusDeepEqual'), 'no')
    assert.equal(idx.assertsBody(null, 'checkBodyEqual'), 'yes')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

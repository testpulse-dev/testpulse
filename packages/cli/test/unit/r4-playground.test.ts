import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'fs'
import path from 'path'
import vm from 'vm'
import { repoRoot } from './helpers.js'
import { analyzeSourceForPlayground } from '../../src/playground-engine.js'

const engineBundlePath = path.join(repoRoot, 'site', 'playground', 'engine.js')
const playgroundHtmlPath = path.join(repoRoot, 'site', 'playground', 'index.html')
const playgroundJsPath = path.join(repoRoot, 'site', 'playground', 'playground.js')
const playgroundCssPath = path.join(repoRoot, 'site', 'playground', 'playground.css')
const landingHtmlPath = path.join(repoRoot, 'site', 'index.html')
const headersPath = path.join(repoRoot, 'site', '_headers')
const sitemapPath = path.join(repoRoot, 'site', 'sitemap.xml')

function loadEngineInSandbox(): {
  analyzeSourceForPlayground: typeof analyzeSourceForPlayground
} {
  assert.ok(existsSync(engineBundlePath), 'site/playground/engine.js must exist')
  const raw = readFileSync(engineBundlePath, 'utf-8')

  assert.doesNotMatch(raw, /\beval\s*\(/, 'bundle must not contain eval(')
  assert.doesNotMatch(raw, /\bnew\s+Function\s*\(/, 'bundle must not contain new Function(')

  // Rewrite trailing ESM export statement so the bundle can execute in a plain node:vm sandbox
  const transformed = raw.replace(/export\s*\{([^}]+)\}\s*;?\s*$/, (_m, inner: string) => {
    const entries = inner.split(',').map(part => {
      const alias = part.trim().match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/)
      return alias ? `${alias[2]}:${alias[1]}` : `${part.trim()}:${part.trim()}`
    })
    return `globalThis.__playgroundExports={${entries.join(',')}};`
  })

  assert.ok(transformed !== raw, 'expected ESM export clause at end of engine.js')

  const sandbox: Record<string, unknown> = {
    require: undefined,
    fs: undefined,
    path: undefined,
    process: undefined,
    Buffer: undefined,
    eval: undefined,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} }
  }
  const ctx = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  })
  vm.runInContext(transformed, ctx, { filename: 'site/playground/engine.js' })

  const exported = sandbox.__playgroundExports as
    | { analyzeSourceForPlayground?: typeof analyzeSourceForPlayground }
    | undefined
  assert.ok(exported && typeof exported.analyzeSourceForPlayground === 'function', 'engine exports analyzeSourceForPlayground')
  return { analyzeSourceForPlayground: exported.analyzeSourceForPlayground }
}

test('playground engine.js runs in node:vm without require, fs, path, process, Buffer, or eval', () => {
  const { analyzeSourceForPlayground: runInVm } = loadEngineInSandbox()

  // 1. Playwright with AI-slop findings + Basic auth secret (tests decodeBase64Utf8 without Buffer)
  const badPlaywright = [
    "import { test, expect } from '@playwright/test'",
    "const authHeader = 'Basic dXNlcjE6c3VwZXJzZWNyZXRwYXNzMTIz'",
    "test('creates a booking', async ({ request, page }) => {",
    '  await page.waitForTimeout(1000)',
    "  const res = await request.post('/api/bookings', { headers: { Authorization: authHeader } })",
    '  expect(res.status()).toBe(201)',
    '  expect(true).toBe(true)',
    '})',
  ].join('\n')

  const pwRes = runInVm(badPlaywright)
  assert.equal(pwRes.framework, 'playwright')
  assert.equal(pwRes.tests, 1)
  assert.equal(pwRes.parseError, undefined)
  const pwRules = new Set(pwRes.issues.map(i => i.rule))
  assert.ok(pwRules.has('no-hard-wait'), `expected no-hard-wait, got ${[...pwRules].join(', ')}`)
  assert.ok(pwRules.has('tautological-assertion'), `expected tautological-assertion, got ${[...pwRules].join(', ')}`)
  assert.ok(pwRules.has('hardcoded-secret'), `expected hardcoded-secret for Basic credential, got ${[...pwRules].join(', ')}`)
  assert.ok(pwRes.score < 100)
  assert.notEqual(pwRes.grade, 'A')

  // 2. Clean Playwright test -> 100 / A / 0 findings
  const cleanPlaywright = [
    "import { test, expect } from '@playwright/test'",
    "test('creates a booking and rejects unauthenticated reads', async ({ request }) => {",
    "  const createRes = await request.post('/api/bookings', { data: { guest: 'Ada', nights: 2 } })",
    '  expect(createRes.status()).toBe(201)',
    '  const created = await createRes.json()',
    "  expect(created.guest).toBe('Ada')",
    '  const anonRes = await request.get(`/api/bookings/${created.id}`)',
    '  expect(anonRes.status()).toBe(401)',
    '})',
  ].join('\n')

  const cleanPwRes = runInVm(cleanPlaywright)
  assert.equal(cleanPwRes.framework, 'playwright')
  assert.equal(cleanPwRes.counts.total, 0, `expected 0 issues, got: ${JSON.stringify(cleanPwRes.issues)}`)
  assert.equal(cleanPwRes.score, 100)
  assert.equal(cleanPwRes.grade, 'A')
  assert.equal(cleanPwRes.tests, 1)

  // 3. Karate with findings
  const badKarate = [
    'Feature: Bookings API',
    '',
    '  Scenario: POST booking returns 201 without checking body',
    "    Given url 'http://localhost:8080/bookings'",
    '    When method post',
    '    Then status 201',
    '',
    '  Scenario: fetch bookings without assertions',
    "    * url 'http://localhost:8080/bookings'",
    '    * def unused = helpers.sleep(500)',
    '    * method get',
  ].join('\n')

  const karateRes = runInVm(badKarate)
  assert.equal(karateRes.framework, 'karate')
  assert.equal(karateRes.tests, 2)
  const karateRules = new Set(karateRes.issues.map(i => i.rule))
  assert.ok(karateRules.has('karate-hardcoded-localhost-url'))
  assert.ok(karateRules.has('karate-status-only-success'))
  assert.ok(karateRules.has('karate-explicit-sleep'))
  assert.ok(karateRules.has('karate-no-assertion'))
  assert.ok(karateRules.has('karate-unchecked-http-call'))

  // 4. Clean Karate test -> 100 / A / 0 findings
  const cleanKarate = [
    'Feature: Bookings API',
    '',
    '  Background:',
    '    * url baseUrl',
    '',
    '  Scenario: creates and verifies a booking',
    "    Given path '/bookings'",
    "    And request { guest: 'Ada Lovelace', nights: 3 }",
    '    When method post',
    '    Then status 201',
    "    And match response.guest == 'Ada Lovelace'",
  ].join('\n')

  const cleanKarateRes = runInVm(cleanKarate)
  assert.equal(cleanKarateRes.framework, 'karate')
  assert.equal(cleanKarateRes.score, 100)
  assert.equal(cleanKarateRes.grade, 'A')
  assert.equal(cleanKarateRes.tests, 1)
  assert.equal(cleanKarateRes.counts.total, 0)
})

test('playground-engine handles syntax errors, inline directives, and parity with bundled engine', () => {
  const vmEngine = loadEngineInSandbox()

  const broken = [
    "import { test } from '@playwright/test'",
    "const apiToken = 'ghp_123456789012345678901234567890123456'",
    "test('broken syntax', async ({ page }) => {",
    '  const x = (',
  ].join('\n')

  const directRes = analyzeSourceForPlayground(broken, { framework: 'playwright' })
  const vmRes = vmEngine.analyzeSourceForPlayground(broken, { framework: 'playwright' })

  assert.ok(directRes.parseError, 'expected parseError on invalid TS syntax')
  assert.equal(vmRes.parseError, directRes.parseError)
  assert.ok(vmRes.issues.some(i => i.rule === 'hardcoded-secret'), 'line-based hygiene still runs on parse error')
  assert.ok(vmRes.issues.every(i => !i.message.includes('ghp_123456789012345678901234567890123456')), 'secret value is masked/redacted')

  const suppressed = [
    "import { test, expect } from '@playwright/test'",
    "test('explicit wait with justification', async ({ page }) => {",
    '  // testpulse-disable-next-line no-hard-wait -- animation settle',
    '  await page.waitForTimeout(250)',
    "  await expect(page.getByRole('main')).toBeVisible()",
    '})',
  ].join('\n')

  const supRes = vmEngine.analyzeSourceForPlayground(suppressed)
  assert.equal(supRes.counts.total, 0)
  assert.equal(supRes.score, 100)
  assert.equal(supRes.grade, 'A')
})

function assertStrictHtmlCspCompliance(htmlPath: string, allowCanonicalLink: boolean) {
  const html = readFileSync(htmlPath, 'utf-8')
  const fileName = path.relative(repoRoot, htmlPath)

  // Every <script> tag must have a src attribute and an empty inner body
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  for (const m of scripts) {
    assert.match(m[1], /\bsrc\s*=/i, `${fileName}: inline <script> without src is forbidden`)
    assert.equal(m[2].trim(), '', `${fileName}: <script> with src must have an empty body`)
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(m[1])
    assert.ok(srcMatch, `${fileName}: <script> src attribute missing quotes`)
    assert.doesNotMatch(srcMatch[1], /^(?:https?:)?\/\//i, `${fileName}: external script URL forbidden: ${srcMatch[1]}`)
  }

  assert.doesNotMatch(html, /<style\b/i, `${fileName}: <style> tag is forbidden`)
  assert.doesNotMatch(html, /\sstyle\s*=/i, `${fileName}: inline style= attribute is forbidden`)
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${fileName}: inline on*= event handler is forbidden`)
  assert.doesNotMatch(html, /<form\b/i, `${fileName}: <form> element is forbidden (form-action 'none')`)

  const imgs = [...html.matchAll(/<img\b([^>]*)>/gi)]
  for (const m of imgs) {
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(m[1])
    if (srcMatch) {
      assert.doesNotMatch(srcMatch[1], /^(?:https?:)?\/\//i, `${fileName}: external img URL forbidden: ${srcMatch[1]}`)
    }
  }

  const links = [...html.matchAll(/<link\b([^>]*)>/gi)]
  for (const m of links) {
    const attrs = m[1]
    const relMatch = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (allowCanonicalLink && relMatch && relMatch[1].toLowerCase() === 'canonical') continue
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (hrefMatch) {
      assert.doesNotMatch(hrefMatch[1], /^(?:https?:)?\/\//i, `${fileName}: external <link> URL forbidden: ${hrefMatch[1]}`)
    }
  }
}

test('site/playground/index.html and site/index.html satisfy strict CSP rules', () => {
  assert.ok(existsSync(playgroundHtmlPath), 'site/playground/index.html must exist')
  assert.ok(existsSync(playgroundJsPath), 'site/playground/playground.js must exist')
  assert.ok(existsSync(playgroundCssPath), 'site/playground/playground.css must exist')

  assertStrictHtmlCspCompliance(playgroundHtmlPath, false)
  assertStrictHtmlCspCompliance(landingHtmlPath, true)

  const landingHtml = readFileSync(landingHtmlPath, 'utf-8')
  assert.match(landingHtml, /href=["']\/playground\/["']/, 'site/index.html should link to /playground/')

  const pgHtml = readFileSync(playgroundHtmlPath, 'utf-8')
  assert.match(pgHtml, /<script[^>]+src=["']\/playground\/playground\.js["']/i)
  assert.match(pgHtml, /<link[^>]+href=["']\/playground\/playground\.css["']/i)
  assert.match(pgHtml, /id=["']pg-framework["']/i)
  assert.match(pgHtml, /id=["']pg-editor["']/i)
  assert.match(pgHtml, /id=["']pg-analyze["']/i)

  const pgJs = readFileSync(playgroundJsPath, 'utf-8')
  assert.doesNotMatch(pgJs, /\beval\s*\(/, 'playground.js must not use eval(')
  assert.doesNotMatch(pgJs, /\bnew\s+Function\s*\(/, 'playground.js must not use new Function(')
  assert.doesNotMatch(pgJs, /\.innerHTML\b/, 'playground.js must not assign innerHTML')
  assert.doesNotMatch(pgJs, /\.style\./, 'playground.js must not mutate inline .style')
})

test('site/_headers preserves strict CSP and caches playground assets; site/sitemap.xml includes /playground/', () => {
  const headers = readFileSync(headersPath, 'utf-8')
  assert.match(headers, /Content-Security-Policy:[^\n]*default-src 'none'/)
  assert.match(headers, /Content-Security-Policy:[^\n]*style-src 'self'/)
  assert.match(headers, /Content-Security-Policy:[^\n]*script-src 'self'/)
  assert.match(headers, /Content-Security-Policy:[^\n]*connect-src 'none'/)
  assert.match(headers, /Content-Security-Policy:[^\n]*form-action 'none'/)
  assert.doesNotMatch(headers, /unsafe-inline|unsafe-eval/i)

  assert.match(headers, /\/playground\/playground\.js\s+Cache-Control:/)
  assert.match(headers, /\/playground\/playground\.css\s+Cache-Control:/)
  assert.match(headers, /\/playground\/engine\.js\s+Cache-Control:/)

  const sitemap = readFileSync(sitemapPath, 'utf-8')
  assert.match(sitemap, /https:\/\/testpulse\.app\/playground\//)
})

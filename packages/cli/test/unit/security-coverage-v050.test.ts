import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { diffOpenApiTargets, parseOpenApiContent } from '../../src/openapi.js'
import { securityCoverageToSarif } from '../../src/reporter/sarif.js'
import { computeSecurityCoverage } from '../../src/security/coverage.js'
import { scaffoldSecurityTests } from '../../src/security/scaffold.js'
import { cliRoot, corpus } from './helpers.js'

const bin = path.join(cliRoot, 'dist', 'index.js')
const run = (args: string[], cwd: string) => {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf-8', timeout: 60_000 })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test('security-coverage --format sarif produces SARIF 2.1.0 anchored to OpenAPI operation line numbers', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tp-sec-sarif-'))
  try {
    const outFile = path.join(tmp, 'sec.sarif')
    const bookingsTests = path.join(corpus, 'ai-generated', 'bookings', 'tests')
    const bookingsSpec = path.join(corpus, 'ai-generated', 'bookings', 'openapi.yaml')

    const res = run(['security-coverage', bookingsTests, '--openapi', bookingsSpec, '--format', 'sarif', '--output', outFile], cliRoot)
    assert.equal(res.code, 0, res.err)

    const sarif = JSON.parse(await readFile(outFile, 'utf-8'))
    assert.equal(sarif.version, '2.1.0')
    const sarifRun = sarif.runs[0]
    assert.equal(sarifRun.tool.driver.name, 'Testpulse Security Coverage')
    assert.ok(sarifRun.results.length > 0)

    const bola = sarifRun.results.find((r: any) => r.ruleId === 'missing-object-level-authz-test')
    assert.ok(bola, 'expected missing-object-level-authz-test in SARIF results')
    assert.match(bola.locations[0].physicalLocation.artifactLocation.uri, /openapi\.yaml$/)
    assert.ok(bola.locations[0].physicalLocation.region.startLine > 1, 'operation line number should point into the spec')
    assert.ok(bola.partialFingerprints?.testpulseSecurityGap)

    // Verify JSON OpenAPI line numbers work too
    const jsonSpec = JSON.stringify({
      openapi: '3.0.3',
      security: [{ bearerAuth: [] }],
      paths: {
        '/orders/{id}': {
          delete: {
            responses: { '204': {}, '401': {}, '403': {} }
          }
        }
      }
    }, null, 2)
    const jsonTargets = parseOpenApiContent(jsonSpec, true)
    assert.ok(jsonTargets[0].line! > 4, `expected JSON verb line > 4, got ${jsonTargets[0].line}`)
    const rep = computeSecurityCoverage(jsonTargets, [])
    const s = securityCoverageToSarif(rep, '/repo/api/openapi.json', '/repo')
    assert.equal(s.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'api/openapi.json')
    assert.equal(s.runs[0].results[0].locations[0].physicalLocation.region.startLine, jsonTargets[0].line)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('security-coverage --scaffold generates deterministic Playwright and Karate security test templates', async () => {
  const bookingsTests = path.join(corpus, 'ai-generated', 'bookings', 'tests')
  const bookingsSpec = path.join(corpus, 'ai-generated', 'bookings', 'openapi.yaml')

  const pw = run(['security-coverage', bookingsTests, '--openapi', bookingsSpec, '--scaffold', 'playwright'], cliRoot)
  assert.equal(pw.code, 0, pw.err)
  assert.match(pw.out, /import \{ test, expect \} from '@playwright\/test'/)
  assert.match(pw.out, /BOLA\/IDOR/)
  assert.match(pw.out, /expect\(\[403, 404\]\)\.toContain\(res\.status\(\)\)/)
  assert.match(pw.out, /expect\(res\.status\(\)\)\.toBe\(403\)/)

  const karate = run(['security-coverage', bookingsTests, '--openapi', bookingsSpec, '--scaffold', 'karate'], cliRoot)
  assert.equal(karate.code, 0, karate.err)
  assert.match(karate.out, /Feature: API security coverage tests/)
  assert.match(karate.out, /Then status 403/)
  assert.match(karate.out, /responseStatus == 403 \|\| responseStatus == 404/)

  // Unit test covering all 4 actionable gap kinds directly
  const spec = `
openapi: 3.0.3
security:
  - bearerAuth: []
paths:
  /invoices/{invoiceId}:
    patch:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [amount]
              properties:
                amount: { type: number, minimum: 1 }
      responses:
        '200': {}
        '401': {}
        '403': {}
`
  const targets = parseOpenApiContent(spec, false)
  const report = computeSecurityCoverage(targets, [])
  const pwCode = scaffoldSecurityTests(report.gaps, targets, 'playwright')
  assert.match(pwCode, /toBe\(401\)/)
  assert.match(pwCode, /toBe\(403\)/)
  assert.match(pwCode, /\[403, 404\]/)
  assert.match(pwCode, /\[400, 422\]/)
  assert.match(pwCode, /"amount":""/)

  const kCode = scaffoldSecurityTests(report.gaps, targets, 'karate')
  assert.match(kCode, /Then status 401/)
  assert.match(kCode, /Then status 403/)
  assert.match(kCode, /responseStatus == 403 \|\| responseStatus == 404/)
  assert.match(kCode, /responseStatus == 400 \|\| responseStatus == 422/)
})

test('security-coverage --openapi-base reports only endpoints added or modified since base git ref', async () => {
  const baseSpec = `
openapi: 3.0.3
security:
  - bearerAuth: []
paths:
  /legacy:
    get:
      responses:
        '200': {}
`
  const headSpec = `
openapi: 3.0.3
security:
  - bearerAuth: []
paths:
  /legacy:
    get:
      responses:
        '200': {}
  /orders/{orderId}:
    delete:
      responses:
        '204': {}
        '403': {}
`
  const diffed = diffOpenApiTargets(parseOpenApiContent(headSpec, false), parseOpenApiContent(baseSpec, false))
  assert.deepEqual(diffed.map(t => `${t.verb} ${t.path}`), ['DELETE /orders/:id'])

  // E2E with a real temporary git repo
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-sec-diff-'))
  try {
    const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    await mkdir(path.join(dir, 'tests'), { recursive: true })
    await writeFile(path.join(dir, 'openapi.yaml'), baseSpec)
    await writeFile(path.join(dir, 'tests', 'api.spec.ts'), "import { test, expect } from '@playwright/test'\ntest('ok', async () => { expect(1).toBe(1) })\n")
    git(['add', '.'])
    git(['commit', '-m', 'base'])
    const baseSha = git(['rev-parse', 'HEAD']).trim()

    await writeFile(path.join(dir, 'openapi.yaml'), headSpec)
    git(['add', 'openapi.yaml'])
    git(['commit', '-m', 'add delete orders'])

    const res = run(['security-coverage', 'tests', '--openapi', 'openapi.yaml', '--openapi-base', baseSha, '--format', 'json'], dir)
    assert.equal(res.code, 0, res.err)
    const report = JSON.parse(res.out)
    assert.deepEqual(report.rows.map((r: any) => `${r.verb} ${r.path}`), ['DELETE /orders/:id'])
    assert.equal(report.diff.totalOperations, 2)
    assert.equal(report.diff.changedOperations, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('single-pass multi-format: --json-output and --sarif-output write both files alongside text output', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tp-multi-'))
  try {
    const jsonFile = path.join(tmp, 'out.json')
    const sarifFile = path.join(tmp, 'out.sarif')
    const dir = path.join(corpus, 'ai-slop')
    const res = run([dir, '--json-output', jsonFile, '--sarif-output', sarifFile, '--no-exit'], cliRoot)
    assert.equal(res.code, 0, res.err)
    assert.match(res.out, /Quality score:/)
    const j = JSON.parse(await readFile(jsonFile, 'utf-8'))
    const s = JSON.parse(await readFile(sarifFile, 'utf-8'))
    assert.equal(typeof j.score, 'number')
    assert.equal(s.version, '2.1.0')
    assert.ok(s.runs[0].results.length > 0)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

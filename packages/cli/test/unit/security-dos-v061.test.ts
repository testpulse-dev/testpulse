import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { scanCodebase } from '../../src/codebase.js'
import { chunkByHeadings } from '../../src/docs.js'
import { resolveLocalImports } from '../../src/judge/index.js'
import { parseOpenApiContent } from '../../src/openapi.js'
import { looksLikeCypress } from '../../src/parsers/cypress.js'
import { detectGherkinFlavour, parseKarate } from '../../src/parsers/karate.js'
import { analyzeSourceForPlayground } from '../../src/playground-engine.js'
import { readBoundedText as pusherReadBoundedText } from '../../src/pusher.js'
import { readBoundedText } from '../../src/utils/http.js'
import { redactSecrets } from '../../src/utils/redact.js'

async function withTempDir(files: Record<string, string>, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-sec-dos-'))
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

/**
 * Builds an adversarial ~4.9 KB YAML OpenAPI spec with 20 paths x 5 methods x 100 anchored params
 * referencing deep `allOf` + `properties` anchors. Without a spec-wide schema visit budget counted
 * before `deref`/`visited`, this explodes across 10,000 parameter traversals.
 */
function buildAdversarialYamlSpec(): string {
  const paramsList = Array.from({ length: 100 }, () => '*p').join(', ')
  const lines = [
    'openapi: 3.0.3',
    'x-defs:',
    '  s5: &s5 { type: string, minLength: 1 }',
    '  s4: &s4 { properties: { a: *s5, b: *s5, c: *s5, d: *s5 } }',
    '  s3: &s3 { properties: { a: *s4, b: *s4, c: *s4, d: *s4 } }',
    '  s2: &s2 { properties: { a: *s3, b: *s3, c: *s3, d: *s3 } }',
    '  s1: &s1 { properties: { a: *s2, b: *s2, c: *s2, d: *s2 } }',
    '  s0: &s0 { allOf: [*s1, *s1, *s1, *s1] }',
    '  p: &p { in: query, name: q, schema: *s0 }',
    '  op: &op',
    `    parameters: [${paramsList}]`,
    '    responses: { "200": {} }',
    'paths:'
  ]
  for (let i = 0; i < 20; i++) {
    lines.push(`  /r${i}:`)
    for (const m of ['get', 'post', 'put', 'delete', 'patch']) {
      lines.push(`    ${m}: *op`)
    }
  }
  return lines.join('\n')
}

/**
 * Builds an adversarial ~5–9 KB JSON OpenAPI spec equivalent using `$ref` to a shared path item
 * with 100 parameter refs across 20 paths x 5 methods (10,000 parameter traversals).
 */
function buildAdversarialJsonSpec(): string {
  const params = Array.from({ length: 100 }, () => ({ $ref: '#/components/parameters/P' }))
  const paths: Record<string, Record<string, unknown>> = {}
  for (let i = 0; i < 20; i++) {
    paths[`/r${i}`] = { $ref: '#/components/x-path' }
  }
  const spec = {
    openapi: '3.0.3',
    components: {
      'x-path': {
        parameters: params,
        get: { responses: { '200': {} } },
        post: { responses: { '200': {} } },
        put: { responses: { '200': {} } },
        delete: { responses: { '200': {} } },
        patch: { responses: { '200': {} } }
      },
      parameters: {
        P: { in: 'query', name: 'q', schema: { $ref: '#/components/schemas/S0' } }
      },
      schemas: {
        S5: { type: 'string', minLength: 1 },
        S4: { properties: { a: { $ref: '#/components/schemas/S5' }, b: { $ref: '#/components/schemas/S5' }, c: { $ref: '#/components/schemas/S5' }, d: { $ref: '#/components/schemas/S5' } } },
        S3: { properties: { a: { $ref: '#/components/schemas/S4' }, b: { $ref: '#/components/schemas/S4' }, c: { $ref: '#/components/schemas/S4' }, d: { $ref: '#/components/schemas/S4' } } },
        S2: { properties: { a: { $ref: '#/components/schemas/S3' }, b: { $ref: '#/components/schemas/S3' }, c: { $ref: '#/components/schemas/S3' }, d: { $ref: '#/components/schemas/S3' } } },
        S1: { properties: { a: { $ref: '#/components/schemas/S2' }, b: { $ref: '#/components/schemas/S2' }, c: { $ref: '#/components/schemas/S2' }, d: { $ref: '#/components/schemas/S2' } } },
        S0: { allOf: [{ $ref: '#/components/schemas/S1' }, { $ref: '#/components/schemas/S1' }, { $ref: '#/components/schemas/S1' }, { $ref: '#/components/schemas/S1' }] }
      }
    },
    paths
  }
  return JSON.stringify(spec)
}

// ── 1. P0 OpenAPI DAG blowup, byte size cap, per-op constraint cap & operation cap ──

test('P0 openapi: adversarial YAML (20x5x100 anchored params) and JSON DAG specs finish in <500ms', () => {
  const yamlSpec = buildAdversarialYamlSpec()
  assert.ok(Buffer.byteLength(yamlSpec, 'utf8') < 10_000, `expected small YAML spec, got ${yamlSpec.length}B`)
  const yamlStart = performance.now()
  const yamlTargets = parseOpenApiContent(yamlSpec, false)
  const yamlMs = performance.now() - yamlStart
  assert.equal(yamlTargets.length, 100)
  assert.ok(yamlMs < 500, `YAML DAG spec took ${yamlMs.toFixed(1)}ms (expected <500ms)`)

  const jsonSpec = buildAdversarialJsonSpec()
  assert.ok(Buffer.byteLength(jsonSpec, 'utf8') < 10_000, `expected compact JSON spec, got ${jsonSpec.length}B`)
  const jsonStart = performance.now()
  const jsonTargets = parseOpenApiContent(jsonSpec, true)
  const jsonMs = performance.now() - jsonStart
  assert.equal(jsonTargets.length, 100)
  assert.ok(jsonMs < 500, `JSON DAG spec took ${jsonMs.toFixed(1)}ms (expected <500ms)`)
})

test('P0 openapi: parseOpenApiContent rejects payloads over 10 MiB and caps constraints/op (200) and operations/spec (2000)', () => {
  const oversized = ' '.repeat(10 * 1024 * 1024 + 10)
  assert.throws(() => parseOpenApiContent(oversized, false), /byte limit/i)
  assert.throws(() => parseOpenApiContent(oversized, true), /byte limit/i)

  const manyParams = Array.from({ length: 300 }, (_, i) => ({
    in: 'query',
    name: `p${i}`,
    required: true,
    schema: { type: 'string', minLength: 1 }
  }))
  const constrainedTargets = parseOpenApiContent(JSON.stringify({
    openapi: '3.0.3',
    paths: {
      '/wide': {
        post: { parameters: manyParams, responses: { '200': {} } }
      }
    }
  }), true)
  assert.equal(constrainedTargets.length, 1)
  assert.ok(
    (constrainedTargets[0].constrainedInputs?.length ?? 0) <= 200,
    `expected <=200 constrainedInputs, got ${constrainedTargets[0].constrainedInputs?.length}`
  )

  const manyPaths: Record<string, Record<string, unknown>> = {}
  for (let i = 0; i < 500; i++) {
    manyPaths[`/p${i}`] = {
      get: { responses: { '200': {} } },
      post: { responses: { '200': {} } },
      put: { responses: { '200': {} } },
      delete: { responses: { '200': {} } },
      patch: { responses: { '200': {} } }
    }
  }
  const cappedOps = parseOpenApiContent(JSON.stringify({ openapi: '3.0.3', paths: manyPaths }), true)
  assert.equal(cappedOps.length, 2000, `expected 2000 capped operations, got ${cappedOps.length}`)
})

// ── 2. P0 codebase.ts ReDoS & maxTotalBytes / maxScannedFiles caps ──────────

test('P0 codebase: 150 KB adversarial Go input runs in <300ms without ReDoS and real Go handlers still classify as controller', async () => {
  const adversarialGo = 'func a ' + 'func a '.repeat(20_000)
  const legitGo = 'package api\nimport "net/http"\nfunc HandleOrders(w http.ResponseWriter, r *http.Request) {}\n'
  const legitService = 'export class DomainOrderService {}\n'

  await withTempDir({
    'adversarial.go': adversarialGo,
    'orders.go': legitGo,
    'domain-order-service.ts': legitService
  }, async (dir) => {
    const start = performance.now()
    const files = await scanCodebase(dir)
    const elapsedMs = performance.now() - start
    assert.ok(elapsedMs < 300, `scanCodebase took ${elapsedMs.toFixed(1)}ms on 150 KB adversarial Go input (expected <300ms)`)
    assert.ok(files.some(f => f.relativePath === 'orders.go' && f.layer === 'controller'), 'real Go handler must still classify as controller')
    assert.ok(files.some(f => f.relativePath === 'domain-order-service.ts' && f.layer === 'service'), 'domain-order-service.ts must classify as service')
    assert.ok(!files.some(f => f.relativePath === 'adversarial.go'), 'adversarial Go file without http.ResponseWriter/Request must stay other')
  })
})

test('P0 codebase: maxTotalBytes and maxScannedFiles cannot be bypassed by layer=other or >2000-line files', async () => {
  const otherPayload = '// ' + 'x'.repeat(49_997) // exactly 50,000 bytes
  const files: Record<string, string> = {}
  for (let i = 0; i < 25; i++) {
    files[`other-${String(i).padStart(2, '0')}.ts`] = otherPayload
  }
  // Sorted after all 25 other-*.ts files (1.25 MB total); must never be reached with maxTotalBytes: 200_000
  files['zz-late.controller.ts'] = 'export class LateController {}\n'

  await withTempDir(files, async (dir) => {
    const res = await scanCodebase(dir, { maxTotalBytes: 200_000 })
    assert.equal(res.length, 0, `expected maxTotalBytes: 200_000 to stop before zz-late.controller.ts, got ${res.map(f => f.relativePath)}`)
  })

  // Also test maxScannedFiles stopping tiny layer=other files before reaching a late controller
  const manyTiny: Record<string, string> = {}
  for (let i = 0; i < 50; i++) {
    manyTiny[`tiny-${String(i).padStart(2, '0')}.ts`] = `export const v${i} = ${i}\n`
  }
  manyTiny['zz-late.controller.ts'] = 'export class LateController {}\n'

  await withTempDir(manyTiny, async (dir) => {
    const res = await scanCodebase(dir, { maxScannedFiles: 20 })
    assert.equal(res.length, 0, `expected maxScannedFiles: 20 to stop before zz-late.controller.ts, got ${res.map(f => f.relativePath)}`)
  })

  // >2000-line files must also count against maxTotalBytes before read
  const longLineFiles: Record<string, string> = {}
  const longContent = Array.from({ length: 2500 }, () => '// 12345678901234567').join('\n') // 52,499 bytes, >2000 lines
  for (let i = 0; i < 6; i++) {
    longLineFiles[`long-${String(i).padStart(2, '0')}.controller.ts`] = longContent
  }
  longLineFiles['zz-late.controller.ts'] = `export class LateController {} // ${'x'.repeat(50_000)}\n`
  await withTempDir(longLineFiles, async (dir) => {
    const res = await scanCodebase(dir, { maxTotalBytes: 200_000 })
    assert.equal(res.length, 0, `expected >2000-line files to count against maxTotalBytes, got ${res.map(f => f.relativePath)}`)
  })
})

// ── 3. P1 redact.ts slug cap (100), hooks.slack-gov.com, ReDoS safety ──────

test('P1 redact: redacts tp_ tokens with 65..100-char slugs, hooks.slack-gov.com webhooks, and stays fast on pathological lines', () => {
  const longSlug85 = 'a'.repeat(85)
  const longSlug100 = 'p' + 'a-b_0'.repeat(19) + '1234'
  assert.equal(longSlug100.length, 100)
  const tok85 = `tp_${longSlug85}_0123456789abcdef0123`
  const tok100 = `tp_${longSlug100}_0123456789abcdef`
  const govSlack = 'https://hooks.slack-gov.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXX'
  const stdSlack = 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXX'

  for (const secret of [tok85, tok100, govSlack, stdSlack]) {
    const out = redactSecrets(`prefix ${secret} suffix`)
    assert.ok(!out.includes(secret), `expected redaction for ${secret}, got: ${out}`)
    assert.ok(out.includes('[REDACTED]'), `expected [REDACTED] marker for ${secret}, got: ${out}`)
  }

  const pathological = [
    `password: secretval${' '.repeat(80_000)}x`,
    `${'password'.repeat(5_000)}: ${' '.repeat(40_000)}x`,
    `-----BEGIN PRIVATE KEY-----${'A'.repeat(40_000)}!`
  ].join('\n')
  const start = performance.now()
  redactSecrets(pathological)
  const elapsedMs = performance.now() - start
  assert.ok(elapsedMs < 300, `redactSecrets took ${elapsedMs.toFixed(1)}ms on pathological input (expected <300ms)`)
})

// ── 4. P1 shared readBoundedText (utils/http.ts) ────────────────────────────

test('P1 utils/http: readBoundedText enforces declared Content-Length and streaming byte limits and is shared by pusher', async () => {
  assert.equal(pusherReadBoundedText, readBoundedText, 'pusher.ts must re-export shared readBoundedText from utils/http.ts')

  const okText = await readBoundedText(new Response('hello world', { headers: { 'content-length': '11' } }), 32)
  assert.equal(okText, 'hello world')

  let canceledOnHeader = false
  const headerStream = new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(new Uint8Array(4)) },
    cancel() { canceledOnHeader = true }
  })
  await assert.rejects(
    () => readBoundedText(new Response(headerStream, { headers: { 'content-length': '9999' } }), 16, 'Test response'),
    /Test response exceeded 16 byte limit/
  )
  assert.equal(canceledOnHeader, true)

  // Non-finite Content-Length falls through to streaming byte enforcement
  let canceledOnStream = false
  const bigStream = new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(new Uint8Array(10).fill(0x61)) },
    cancel() { canceledOnStream = true }
  })
  await assert.rejects(
    () => readBoundedText(new Response(bigStream, { headers: { 'content-length': 'NaN' } }), 15, 'Stream'),
    /Stream exceeded 15 byte limit/
  )
  assert.equal(canceledOnStream, true)

  // Null-body Response fallback checks Buffer.byteLength
  const synthetic = {
    headers: new Headers(),
    body: null,
    text: async () => 'x'.repeat(25)
  } as unknown as Response
  await assert.rejects(() => readBoundedText(synthetic, 20, 'NullBody'), /NullBody exceeded 20 byte limit/)
})

// ── 5. Red-Team v0.6.1: ReDoS, OpenAPI param-spread DoS, Cucumber isolation, Judge import cap ──

test('Red-Team #1: looksLikeCypress finishes <250ms on 20k repeated import tokens without ReDoS', () => {
  const payload = 'import a '.repeat(20_000)
  const t0 = performance.now()
  const detected = looksLikeCypress('foo.ts', payload)
  const elapsedMs = performance.now() - t0
  assert.equal(detected, false)
  assert.ok(elapsedMs < 250, `looksLikeCypress took ${elapsedMs.toFixed(1)}ms (expected <250ms)`)

  assert.equal(looksLikeCypress('foo.ts', "import 'cypress'"), true)
  assert.equal(looksLikeCypress('foo.ts', "import { defineConfig } from 'cypress'"), true)
  assert.equal(looksLikeCypress('foo.ts', "const c = require('cypress')"), true)
})

test('Red-Team #2 & QA #3: KARATE_DSL_SIGNAL finishes <250ms on 40k newlines, detects callonce, and isolates Karate-only rules from Cucumber', () => {
  const payload = '\n'.repeat(40_000) + 'x'
  const t0 = performance.now()
  const flavour = detectGherkinFlavour(payload)
  const elapsedMs = performance.now() - t0
  assert.equal(flavour, 'cucumber')
  assert.ok(elapsedMs < 250, `detectGherkinFlavour took ${elapsedMs.toFixed(1)}ms (expected <250ms)`)

  assert.equal(
    detectGherkinFlavour('Feature: Auth\n  Scenario: init\n    * callonce read("auth.feature")\n'),
    'karate'
  )

  // QA #3: Pure Cucumber .feature must never fire karate-hardcoded-uuid or karate-status-only-success
  const cucumberSrc = [
    'Feature: Checkout',
    '  Scenario: submits order with correlation id',
    '    Given a logged-in shopper',
    '    When request contains 550e8400-e29b-41d4-a716-446655440000',
    '    Then the order is accepted'
  ].join('\n')
  assert.equal(detectGherkinFlavour(cucumberSrc), 'cucumber')
  const cucumberIssues = parseKarate(cucumberSrc, 'checkout.feature')
  assert.deepEqual(
    cucumberIssues.filter(i => i.rule === 'karate-hardcoded-uuid' || i.rule === 'karate-status-only-success'),
    [],
    `Cucumber feature must not trigger Karate-only rules, got: ${JSON.stringify(cucumberIssues)}`
  )
})

test('Red-Team #3: OpenAPI 1 MB YAML with 500k anchored parameters aliased across 250 paths x 8 verbs finishes <500ms', () => {
  const lines = [
    'openapi: 3.0.3',
    'x-defs:',
    `  big: &big [${'0,'.repeat(499_999)}0]`,
    '  op: &op',
    '    parameters: *big',
    '    responses: { "200": {} }',
    'paths:'
  ]
  for (let i = 0; i < 250; i++) {
    lines.push(`  /p${i}:`)
    for (const v of ['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'trace']) {
      lines.push(`    ${v}: *op`)
    }
  }
  const yamlSpec = lines.join('\n')
  const t0 = performance.now()
  const targets = parseOpenApiContent(yamlSpec, false)
  const elapsedMs = performance.now() - t0
  assert.equal(targets.length, 2000)
  assert.ok(elapsedMs < 500, `parseOpenApiContent took ${elapsedMs.toFixed(1)}ms on 500k anchored parameters (expected <500ms)`)
})

test('Red-Team #4: chunkByHeadings finishes <250ms on 20k "A \\n" lines without ReDoS', () => {
  const payload = 'A \n'.repeat(20_000) + 'x'
  const t0 = performance.now()
  const chunks = chunkByHeadings(payload)
  const elapsedMs = performance.now() - t0
  assert.ok(chunks.length > 0)
  assert.ok(elapsedMs < 250, `chunkByHeadings took ${elapsedMs.toFixed(1)}ms (expected <250ms)`)

  const normal = chunkByHeadings('# Overview\nhello\nSYSTEM OVERVIEW\nworld')
  assert.deepEqual(normal.map(c => c.heading), ['Overview', 'SYSTEM OVERVIEW'])
})

test('Red-Team #5: playground-engine KARATE_FILE_RE & KARATE_STEP_RE finish <500ms on pathological inputs', () => {
  const p1 = '@a\n'.repeat(25_000) + 'x'
  const t0 = performance.now()
  analyzeSourceForPlayground(p1, { framework: 'auto' })
  const ms1 = performance.now() - t0
  assert.ok(ms1 < 500, `analyzeSourceForPlayground("@a\\n"*25k) took ${ms1.toFixed(1)}ms (expected <500ms)`)

  const p2 = ' \n'.repeat(20_000) + 'x'
  const t1 = performance.now()
  analyzeSourceForPlayground(p2, { framework: 'auto' })
  const ms2 = performance.now() - t1
  assert.ok(ms2 < 500, `analyzeSourceForPlayground(" \\n"*20k) took ${ms2.toFixed(1)}ms (expected <500ms)`)

  const karateRes = analyzeSourceForPlayground(
    '@smoke\nFeature: Orders\n  Scenario: list\n    * url "https://api.example.com"\n    * method get\n    * status 200\n',
    { framework: 'auto' }
  )
  assert.equal(karateRes.framework, 'karate')
})

test('Red-Team #14: judge resolveLocalImports skips imported modules exceeding 2 MiB MAX_FILE_BYTES', async () => {
  const hugeModule = `export const blob = "${'x'.repeat(2 * 1024 * 1024 + 128)}"\n`
  const smallModule = 'export const smallMarker = "SMALL_OK"\n'
  const testSrc = [
    "import { blob } from './huge.js'",
    "import { smallMarker } from './small.js'",
    "test('ok', () => {})"
  ].join('\n')

  await withTempDir({
    'huge.ts': hugeModule,
    'small.ts': smallModule,
    'sample.spec.ts': testSrc
  }, async (dir) => {
    const resolved = await resolveLocalImports(testSrc, path.join(dir, 'sample.spec.ts'), dir)
    assert.deepEqual(resolved.map(r => r.rel), ['small.ts'], `expected huge.ts to be skipped, got: ${resolved.map(r => r.rel)}`)
  })
})

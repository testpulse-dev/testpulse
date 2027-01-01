import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'child_process'
import { readFileSync } from 'fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { analyzeDirectory } from '../../src/analyzer.js'
import { scanCodebase } from '../../src/codebase.js'
import { detectProjectLayout, renderWorkflowYaml } from '../../src/commands/init.js'
import { runJudge } from '../../src/commands/judge.js'
import { judgeFile } from '../../src/judge/index.js'
import { parseJunitFile } from '../../src/junit.js'
import { handleRpcMessage } from '../../src/mcp/server.js'
import { parseOpenApiContent, parseOpenApiFile } from '../../src/openapi.js'
import { pushRun } from '../../src/pusher.js'
import { karateExcessiveRetryWindow } from '../../src/rules/karate-excessive-retry-window.js'
import { computeScore } from '../../src/scoring.js'
import { computeSecurityCoverage } from '../../src/security/coverage.js'
import { readBaselineFile } from '../../src/utils/baseline.js'
import { loadConfig } from '../../src/utils/config.js'
import { fingerprintFor } from '../../src/utils/fingerprint.js'
import { redactSecrets } from '../../src/utils/redact.js'
import { cliRoot } from './helpers.js'

const bin = path.join(cliRoot, 'dist', 'index.js')
const pkg = JSON.parse(readFileSync(path.join(cliRoot, 'package.json'), 'utf-8')) as {
  exports?: Record<string, unknown>
  files?: string[]
}

function runCli(args: string[], cwd: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, ANTHROPIC_API_KEY: '' }
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  }).trim()
}

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-wave-a-'))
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

// ── 1. B1: exports with exact transitive .d.ts allowlist & exclude playground-engine.js ──

test('B1: package.json exports declare paired { types, default } backed by exact .d.ts allowlist and exclude playground-engine.js', () => {
  for (const key of ['.', './analyzer', './codebase', './junit', './scoring', './utils/redact']) {
    const entry = pkg.exports?.[key] as { types?: string; default?: string } | undefined
    assert.equal(typeof entry, 'object', `exports[${key}] must declare { types, default }`)
    assert.equal(typeof entry?.default, 'string', `exports[${key}].default must be a string`)
    assert.equal(typeof entry?.types, 'string', `exports[${key}].types must be a string`)
    assert.ok(pkg.files?.includes(entry.types.replace(/^\.\//, '')), `files must allowlist ${entry.types}`)
  }
  assert.equal(pkg.exports?.['./package.json'], './package.json')
  assert.ok(pkg.files?.includes('!dist/playground-engine.js'), 'files must exclude !dist/playground-engine.js')
  assert.ok(pkg.files?.includes('!dist/**/*.d.ts'), 'files must exclude stray !dist/**/*.d.ts')
  assert.ok(pkg.files?.includes('!dist/**/*.d.ts.map'), 'files must exclude !dist/**/*.d.ts.map')
})

// ── 2. B2: subdir scan reports in-subtree resolvedCount, prune & stale ignores while leaving out-of-subtree alone ──

test('B2: subdir scan e2e/ detects resolved & stale entries in e2e/ while leaving other/ entries untouched', async () => {
  const fixedSpec = [
    "import { test, expect } from '@playwright/test'",
    "test('now asserted', async ({ page }) => {",
    "  await expect(page.getByText('ok')).toBeVisible()",
    '})'
  ].join('\n')
  const specB = "import { test } from '@playwright/test'\ntest('empty b', async () => {})\n"
  const fpFixed = fingerprintFor('no-assertion', 'e2e/a.spec.ts', "test('now asserted', async ({ page }) => {")
  const fpOther = fingerprintFor('no-assertion', 'other/b.spec.ts', "test('empty b', async () => {})")

  await withTempProject({
    'e2e/a.spec.ts': fixedSpec,
    'other/b.spec.ts': specB,
    '.testpulse/ignores.json': JSON.stringify({
      version: 1,
      ignores: [
        { fingerprint: fpFixed, rule: 'no-assertion', file: 'e2e/a.spec.ts', reason: 'fixed' },
        { fingerprint: fpOther, rule: 'no-assertion', file: 'other/b.spec.ts', reason: 'other dir' }
      ]
    }),
    '.testpulse/baseline.json': JSON.stringify({
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      count: 2,
      entries: [
        { fingerprint: fpFixed, rule: 'no-assertion', file: 'e2e/a.spec.ts' },
        { fingerprint: fpOther, rule: 'no-assertion', file: 'other/b.spec.ts' }
      ]
    })
  }, async (dir) => {
    const subOut = await analyzeDirectory(path.join(dir, 'e2e'))
    assert.deepEqual(subOut.staleIgnoreFingerprints, [fpFixed], 'only in-subtree ignore should be reported stale')

    const subCli = runCli(['e2e', '--format', 'json', '--no-exit'], dir)
    assert.equal(subCli.code, 0, subCli.err)
    const subJson = JSON.parse(subCli.out)
    assert.equal(subJson.baseline?.resolved, 1, 'subdir scan must report in-subtree fixed baseline entry as resolved')

    // Explicit --baseline outside .testpulse/ (e.g. repo-root baseline.json) must anchor baselineRoot to repo root, not parent dir
    const customBaselinePath = path.join(dir, 'baseline.json')
    await writeFile(customBaselinePath, await readFile(path.join(dir, '.testpulse', 'baseline.json'), 'utf-8'))
    const customCli = runCli(['e2e', '--baseline', 'baseline.json', '--format', 'json', '--no-exit'], dir)
    assert.equal(customCli.code, 0, customCli.err)
    const customJson = JSON.parse(customCli.out)
    assert.equal(customJson.baseline?.resolved, 1, 'explicit --baseline outside .testpulse/ must still detect in-subtree resolved entries')

    const pruneCli = runCli(['baseline', 'e2e', '--prune'], dir)
    assert.equal(pruneCli.code, 0, pruneCli.err)
    const pruned = JSON.parse(await readFile(path.join(dir, '.testpulse', 'baseline.json'), 'utf-8')) as {
      count: number
      entries: Array<{ fingerprint: string }>
    }
    assert.equal(pruned.count, 1, '--prune must remove fixed e2e/ entry and keep untouched other/ entry')
    assert.deepEqual(pruned.entries.map(e => e.fingerprint), [fpOther])
  })
})

// ── 3. B3: fail closed on corrupt baseline.json ────────────────────────────

test('B3: corrupt .testpulse/baseline.json fails closed (throw, CLI exit 2, MCP isError: true); absent returns null', async () => {
  await withTempProject({
    'e2e/a.spec.ts': "import { test, expect } from '@playwright/test'\ntest('ok', async () => { expect(1).toBe(1) })\n",
    '.testpulse/baseline.json': '<<<<<<< HEAD\n{}\n'
  }, async (dir) => {
    assert.equal(await readBaselineFile(path.join(dir, '.testpulse', 'missing.json')), null)
    await assert.rejects(
      () => readBaselineFile(path.join(dir, '.testpulse', 'baseline.json')),
      /Invalid baseline file/i
    )

    const cliRes = runCli(['e2e'], dir)
    assert.equal(cliRes.code, 2, `expected exit 2, got ${cliRes.code}: ${cliRes.out} ${cliRes.err}`)

    const mcpRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'testpulse_analyze', arguments: { path: '.' } }
    }, { workspaceRoot: dir, toolTimeoutMs: 10_000 })
    assert.equal((mcpRes?.result as { isError?: boolean })?.isError, true, 'MCP must fail closed on corrupt baseline')
  })
})

// ── 4. P1: scoring 100% parseError with regex info finding returns 0/F ───────

test('P1 scoring: 100% parseError file with insecure-http info finding scores 0/F instead of 97/A', async () => {
  const direct = computeScore({ files: 1, cleanFiles: 0, tests: 0, critical: 0, warning: 0, info: 1, parseErrors: 1 })
  assert.equal(direct.score, 0)
  assert.equal(direct.grade, 'F')

  await withTempProject({
    'e2e/broken.spec.ts': "import { test } from '@playwright/test'\nconst url = 'http://api.acme-corp.io/orders'\ntest( {\n"
  }, async (dir) => {
    const cli = runCli(['e2e', '--format', 'json', '--no-exit'], dir)
    assert.equal(cli.code, 0, cli.err)
    const json = JSON.parse(cli.out) as { score: number; grade: string; files: Array<{ parseError?: string; issues: Array<{ rule: string; severity: string }> }> }
    assert.ok(json.files[0]?.parseError, 'broken.spec.ts must report parseError')
    assert.ok(
      json.files[0]?.issues.some(i => i.rule === 'insecure-http' && i.severity === 'info'),
      `expected insecure-http info finding, got ${JSON.stringify(json.files)}`
    )
    assert.equal(json.score, 0)
    assert.equal(json.grade, 'F')
  })
})

// ── 5. P1: security/coverage.ts DELETE & root / with basePath ────────────────

test('P1 security/coverage: DELETE ignores path-only constraints, stays critical for 401/BOLA, and root / matches basePath with trailing slash', () => {
  const delReport = computeSecurityCoverage(
    [{ verb: 'DELETE', path: '/orders/:id', secured: true, hasObjectId: true, constrainedInputs: ['path:id'] }],
    []
  )
  assert.ok(
    !delReport.gaps.some(g => g.check === 'missing-input-validation-test'),
    `unexpected input validation gap for DELETE: ${JSON.stringify(delReport.gaps)}`
  )
  assert.equal(delReport.gaps.find(g => g.check === 'missing-unauthenticated-test')?.severity, 'critical')
  assert.equal(delReport.gaps.find(g => g.check === 'missing-object-level-authz-test')?.severity, 'critical')

  const rootTargets = parseOpenApiContent(
    [
      'openapi: 3.0.3',
      'servers:',
      '  - url: https://api.example.com/api/v1',
      'paths:',
      '  /:',
      '    get:',
      '      responses: { "200": {} }'
    ].join('\n'),
    false
  )
  const rootReport = computeSecurityCoverage(rootTargets, [
    { verb: 'GET', path: '/api/v1/', file: 'a.spec.ts', line: 1, scenarioName: 'root', via: 'direct', kinds: ['happy'], status: 200 }
  ])
  assert.equal(rootReport.gaps.length, 0, `expected zero gaps, got ${JSON.stringify(rootReport.gaps)}`)
  assert.equal(rootReport.rows[0].testedAt.length, 1)
})

// ── 6. P1: openapi.ts DAG blowup + file size caps ────────────────────────────

test('P1 openapi DAG anchor bomb finishes in <250ms and file size caps reject oversized inputs', async () => {
  const dagYaml = [
    'openapi: 3.0.3',
    'paths:',
    '  /x:',
    '    post:',
    '      requestBody:',
    '        content:',
    '          application/json:',
    '            schema:',
    '              &a',
    '              allOf:',
    '                - &b { allOf: [&c { allOf: [&d { allOf: [&e { allOf: [{ type: string }] }, *e] }, *d] }, *c] }',
    '                - *b',
    '                - *b',
    '                - *b',
    '      responses: { "200": {} }'
  ].join('\n')
  const start = Date.now()
  parseOpenApiContent(dagYaml, false)
  assert.ok(Date.now() - start < 250, `DAG parse took ${Date.now() - start}ms`)

  await withTempProject({}, async (dir) => {
    const bigSpec = path.join(dir, 'big.json')
    await writeFile(bigSpec, ' '.repeat(10 * 1024 * 1024 + 10))
    await assert.rejects(() => parseOpenApiFile(bigSpec), /limit|size|MB/i)

    const bigCfg = path.join(dir, '.testpulse', 'config.json')
    await mkdir(path.dirname(bigCfg), { recursive: true })
    await writeFile(bigCfg, ' '.repeat(2 * 1024 * 1024 + 10))
    await assert.rejects(() => loadConfig(dir), /limit|size|MB/i)

    const bigTest = path.join(dir, 'big.spec.ts')
    await writeFile(bigTest, ' '.repeat(2 * 1024 * 1024 + 10))
    await assert.rejects(() => judgeFile(bigTest, [], { apiKey: 'k', model: 'm' }), /limit|size|MB/i)
  })
})

// ── 7. P1: scanCodebase maxFiles & maxTotalBytes caps ────────────────────────

test('P1 scanCodebase respects maxFiles and maxTotalBytes caps', async () => {
  await withTempProject({
    'a.controller.ts': 'export class AController {} // ' + 'x'.repeat(100),
    'b.controller.ts': 'export class BController {} // ' + 'x'.repeat(100),
    'c.controller.ts': 'export class CController {} // ' + 'x'.repeat(100)
  }, async (dir) => {
    const cappedFiles = await scanCodebase(dir, { maxFiles: 2 })
    assert.equal(cappedFiles.length, 2)

    const cappedBytes = await scanCodebase(dir, { maxTotalBytes: 280 })
    assert.ok(cappedBytes.length >= 1 && cappedBytes.length <= 2, `expected <=2 files, got ${cappedBytes.length}`)
  })
})

// ── 8. P1: karate-excessive-retry-window strictly > 60s ──────────────────────

test('P1 karate-excessive-retry-window ignores 60s (12x5000ms) and flags 61s', () => {
  const exact60 = karateExcessiveRetryWindow({
    name: 'exact 60s',
    line: 1,
    tags: [],
    steps: [{ keyword: '*', line: 2, text: 'configure retry = { count: 12, interval: 5000 }' }]
  })
  assert.equal(exact60.length, 0)

  const over60 = karateExcessiveRetryWindow({
    name: 'over 60s',
    line: 1,
    tags: [],
    steps: [{ keyword: '*', line: 2, text: 'configure retry = { count: 61, interval: 1000 }' }]
  })
  assert.equal(over60.length, 1)
})

// ── 9. P1: >2,000 TS index eviction, endpointsOnly parseError, judge fail-closed, MCP parseErrors ──

test('P1 analyzer preserves test files and imports past 2000 TS files and surfaces endpointsOnly parseError', async () => {
  const files: Record<string, string> = {}
  for (let i = 0; i < 2005; i++) {
    files[`apps/aaa-${String(i).padStart(4, '0')}.ts`] = `export const v${i} = ${i}\n`
  }
  files['pages/LoginPage.ts'] = [
    "import { expect, type Page } from '@playwright/test'",
    'export class LoginPage {',
    '  constructor(private readonly page: Page) {}',
    '  async openDashboard() {',
    "    await expect(this.page.getByText('Home')).toBeVisible()",
    '  }',
    '}'
  ].join('\n')
  files['zzz/login.spec.ts'] = [
    "import { test } from '@playwright/test'",
    "import { LoginPage } from '../pages/LoginPage'",
    "test('logs in', async ({ page }) => {",
    '  const loginPage = new LoginPage(page)',
    '  await loginPage.openDashboard()',
    '})'
  ].join('\n')

  await withTempProject(files, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const noAssert = out.results.flatMap(r => r.issues.filter(i => i.rule === 'no-assertion'))
    assert.equal(noAssert.length, 0, 'test file and its Page Object must not be evicted past 2000 TS files')
  })

  await withTempProject({
    'tests/broken.spec.ts': "import { test } from '@playwright/test'\ntest('broken', async ({ request }) => { await request.get(\n"
  }, async (dir) => {
    const epOut = await analyzeDirectory(dir, { endpointsOnly: true, skipIgnores: true })
    assert.ok(epOut.results[0]?.parseError, 'endpointsOnly must surface parseError for syntax errors')

    const mcpRes = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'testpulse_analyze', arguments: { path: '.' } }
    }, { workspaceRoot: dir, toolTimeoutMs: 10_000 })
    const payload = JSON.parse(/```json\r?\n([\s\S]+?)\r?\n```/.exec((mcpRes!.result as { content: Array<{ text: string }> }).content[0].text)![1])
    assert.equal(payload.parseErrors?.length, 1, 'MCP testpulse_analyze must include parseErrors when files fail to parse')
    assert.equal(payload.score, 0)
    assert.equal(payload.grade, 'F')

    const origExitCode = process.exitCode
    const origKey = process.env.ANTHROPIC_API_KEY
    try {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key'
      process.exitCode = undefined
      await runJudge([dir, '--min-score', '4', '--no-cache'])
      assert.equal(process.exitCode, 2, 'runJudge --min-score must fail closed with exit 2 on syntax errors')
    } finally {
      process.exitCode = origExitCode
      if (origKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = origKey
    }
  })
})

// ── 10. P2: redaction gaps & init walkFiles / default branch ────────────────

test('P2 redaction scrubs Testpulse tokens & Slack/Discord webhooks across redact, junit, pusher, coverage', async () => {
  const tpToken = 'tp_demo_0123456789abcdef0123'
  const tpsToken = 'tps_' + 'a'.repeat(32)
  const slackHook = 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXX'
  const discordHook = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz012345'

  for (const secret of [tpToken, tpsToken, slackHook, discordHook]) {
    const out = redactSecrets(`leak ${secret} end`)
    assert.ok(!out.includes(secret), `failed to redact ${secret}: ${out}`)
  }

  await withTempProject({
    'junit.xml': `<testsuite name="suite ${tpToken}"><testcase name="case ${slackHook}" classname="cls ${tpsToken}"/></testsuite>`
  }, async (dir) => {
    const scenarios = await parseJunitFile(path.join(dir, 'junit.xml'))
    assert.equal(scenarios.length, 1)
    const serialized = JSON.stringify(scenarios)
    assert.ok(!serialized.includes(tpToken) && !serialized.includes(slackHook) && !serialized.includes(tpsToken), serialized)
  })

  const cov = computeSecurityCoverage(
    [{ verb: 'GET', path: `/hook/${tpToken}`, rawPath: `/hook/${tpToken}`, secured: true, responseCodes: ['200'] }],
    [
      { verb: 'GET', path: `/hook/${tpToken}`, file: 'a.spec.ts', line: 1, scenarioName: `uses ${discordHook}`, via: 'direct', kinds: ['happy'], status: 200 },
      { verb: 'GET', path: `/extra/${tpToken}`, file: 'a.spec.ts', line: 2, scenarioName: 'undocumented', via: 'direct', kinds: ['happy'], status: 200 }
    ]
  )
  assert.ok(!JSON.stringify(cov).includes(tpToken), 'gap path, rawPath, detail, and row path must all be redacted')
  assert.ok(!JSON.stringify(cov).includes(discordHook), 'row scenarioName must be redacted')

  let sentBody = ''
  const origFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    sentBody = String(init?.body ?? '')
    return new Response(JSON.stringify({ runId: 'run-1' }), { status: 200 })
  }
  try {
    await pushRun([], { filesScanned: 0, totalIssues: 0, critical: 0, score: 100, details: computeScore({ tests: 0, files: 0, cleanFiles: 0, critical: 0, warning: 0, info: 0 }) }, {
      url: 'http://127.0.0.1:9999',
      projectSlug: 'demo',
      endpoints: [{ verb: 'GET', path: `/cb/${tpToken}`, file: 'a.spec.ts', line: 1, scenarioName: `hook ${slackHook}`, via: 'direct' }]
    })
    assert.ok(!sentBody.includes(tpToken) && !sentBody.includes(slackHook), `pusher leaked secret: ${sentBody}`)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('P2 init detects default branch master and skips node_modules', async () => {
  await withTempProject({
    'node_modules/pkg/evil.spec.ts': "import { test } from '@playwright/test'\ntest('x', async () => {})\n",
    'e2e/real.spec.ts': "import { test } from '@playwright/test'\ntest('y', async () => {})\n"
  }, async (dir) => {
    git(dir, 'init', '-b', 'master')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'init')

    const detected = await detectProjectLayout(dir)
    assert.deepEqual(detected.testDirs, ['e2e'])

    const initOut = runCli(['init'], dir)
    assert.equal(initOut.code, 0, initOut.err)
    assert.ok(initOut.out.includes('changed-since: origin/master'), initOut.out)

    const yaml = (renderWorkflowYaml as (d: string, o: string | null, b?: string) => string)('e2e', null, 'master')
    assert.ok(yaml.includes('changed-since: origin/master'), yaml)
  })
})

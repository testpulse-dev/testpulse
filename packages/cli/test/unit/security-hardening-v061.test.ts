import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { analyzeDirectory } from '../../src/analyzer.js'
import { findJunitFiles, parseJunitFile } from '../../src/junit.js'
import { findDocFiles } from '../../src/docs.js'
import { scanAiApp } from '../../src/rules/ai-app.js'
import { redactSecrets } from '../../src/utils/redact.js'
import { loadConfig } from '../../src/utils/config.js'
import { pushRun } from '../../src/pusher.js'
import { computeScore } from '../../src/scoring.js'

const withTemp = async (prefix: string, fn: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('analyzeDirectory skips symlinks inside subdirs pointing outside workspace', async () => {
  await withTemp('tp-sym-', async (parent) => {
    const workspace = path.join(parent, 'workspace')
    const outside = path.join(parent, 'outside')
    await mkdir(path.join(workspace, 'tests'), { recursive: true })
    await mkdir(outside, { recursive: true })

    await writeFile(
      path.join(workspace, 'tests', 'local.spec.ts'),
      "import { test } from '@playwright/test'\ntest('ok', async ({ page }) => { await page.waitForTimeout(100) })\n"
    )
    const outsideSpec = path.join(outside, 'secret.spec.ts')
    await writeFile(
      outsideSpec,
      "import { test } from '@playwright/test'\ntest('leak', async ({ page }) => { await page.waitForTimeout(500) })\n"
    )
    await symlink(outsideSpec, path.join(workspace, 'tests', 'linked.spec.ts'))
    await symlink(outside, path.join(workspace, 'tests', 'linked-dir'))

    const outcome = await analyzeDirectory(workspace, { rootBoundary: workspace })
    const files = outcome.results.map(r => path.basename(r.file))
    assert.deepEqual(files, ['local.spec.ts'])
  })
})

test('resolveRelativeTsImports does not read files escaping rootBoundary', async () => {
  await withTemp('tp-ts-bound-', async (parent) => {
    const workspace = path.join(parent, 'workspace')
    const nested = path.join(workspace, 'a', 'b', 'c')
    await mkdir(nested, { recursive: true })

    const outsideHelper = path.join(parent, 'outside-helper.ts')
    const secretMarker = 'EXTERNAL_BOUNDARY_HELPER_SECRET_9876'
    await writeFile(
      outsideHelper,
      `import { expect } from '@playwright/test'\nexport const OUTSIDE_KEY = '${secretMarker}'\nexport async function doPageWork(page: any) { await expect(page).toHaveTitle(/ok/) }\n`
    )
    await writeFile(
      path.join(nested, 'app.spec.ts'),
      [
        "import { test } from '@playwright/test'",
        "import { doPageWork } from '../../../../outside-helper'",
        "test('boundary', async ({ page }) => { await doPageWork(page) })"
      ].join('\n')
    )

    const allowed = await analyzeDirectory(workspace, { rootBoundary: parent })
    const blocked = await analyzeDirectory(workspace, { rootBoundary: workspace })
    assert.equal(blocked.results.length, 1)
    assert.ok(
      !allowed.results[0].issues.some(i => i.rule === 'no-assertion'),
      `expected helper inside boundary to suppress no-assertion: ${JSON.stringify(allowed.results[0].issues)}`
    )
    const serialized = JSON.stringify(blocked)
    assert.ok(!serialized.includes(secretMarker), serialized)
    assert.ok(
      blocked.results[0].issues.some(i => i.rule === 'no-assertion'),
      `expected helper outside rootBoundary NOT to be traced: ${JSON.stringify(blocked.results[0].issues)}`
    )
  })
})

test('analyzeDirectory skips node_modules and handles directory named weird.spec.ts without EISDIR', async () => {
  await withTemp('tp-walk-', async (dir) => {
    await mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(
      path.join(dir, 'node_modules', 'pkg', 'dep.spec.ts'),
      "import { test } from '@playwright/test'\ntest('dep', async ({ page }) => { await page.waitForTimeout(100) })\n"
    )
    await mkdir(path.join(dir, 'weird.spec.ts'), { recursive: true })
    await writeFile(
      path.join(dir, 'weird.spec.ts', 'real.spec.ts'),
      "import { test } from '@playwright/test'\ntest('inner', async ({ page }) => { await page.waitForTimeout(100) })\n"
    )
    await mkdir(path.join(dir, 'coverage'), { recursive: true })
    await writeFile(
      path.join(dir, 'coverage', 'cov.spec.ts'),
      "import { test } from '@playwright/test'\ntest('cov', async ({ page }) => { await page.waitForTimeout(100) })\n"
    )

    const outcome = await analyzeDirectory(dir)
    const files = outcome.results.map(r => path.relative(dir, r.file).replace(/\\/g, '/'))
    assert.deepEqual(files, ['weird.spec.ts/real.spec.ts'])
    assert.equal(outcome.results[0].parseError, undefined)
  })
})

test('analyzeDirectory skips oversized test files (>2 MB) without failing or reading contents', async () => {
  await withTemp('tp-big-', async (dir) => {
    const bigSpec = path.join(dir, 'huge.spec.ts')
    const bigTest = path.join(dir, 'huge.test.ts')
    const header = "import { test } from '@playwright/test'\ntest('big', async () => {})\n"
    const pad = '// ' + 'a'.repeat(2 * 1024 * 1024 + 1024) + '\n'
    await writeFile(bigSpec, header + pad)
    await writeFile(bigTest, header + pad)

    const outcome = await analyzeDirectory(dir)
    assert.equal(outcome.results.length, 2)
    for (const r of outcome.results) {
      assert.equal(r.parseError, 'skipped: larger than 2 MB')
      assert.deepEqual(r.issues, [])
    }
  })
})

test('loadConfig stops traversal at stopAt boundary', async () => {
  await withTemp('tp-cfg-', async (parent) => {
    const workspace = path.join(parent, 'workspace')
    const sub = path.join(workspace, 'apps', 'web')
    await mkdir(path.join(parent, '.testpulse'), { recursive: true })
    await mkdir(sub, { recursive: true })
    await writeFile(
      path.join(parent, '.testpulse', 'config.json'),
      JSON.stringify({ scanUnitTests: true })
    )

    const unbounded = await loadConfig(sub)
    assert.equal(unbounded.config?.scanUnitTests, true)

    const bounded = await loadConfig(sub, { stopAt: workspace })
    assert.equal(bounded.configDir, null)
    assert.equal(bounded.config, null)
  })
})

test('findJunitFiles and findDocFiles reject ../ globs, absolute escapes, and wrong direct doc extensions', async () => {
  await withTemp('tp-escape-', async (parent) => {
    const root = path.join(parent, 'root')
    const escape = path.join(parent, 'escape')
    await mkdir(root, { recursive: true })
    await mkdir(escape, { recursive: true })

    await writeFile(path.join(escape, 'r.xml'), '<testsuite name="x"/>')
    await writeFile(path.join(escape, 'secret.md'), '# Secret')
    await writeFile(path.join(root, 'notes.md'), '# OK')
    await writeFile(path.join(root, '.env'), 'API_KEY=secret123456')

    assert.deepEqual(await findJunitFiles(root, '../escape/*.xml'), [])
    assert.deepEqual(await findJunitFiles(root, '../escape/r.xml'), [])
    assert.deepEqual(await findJunitFiles(root, path.join(escape, 'r.xml')), [])
    assert.deepEqual(await findJunitFiles(root, path.join(escape, '*.xml')), [])

    assert.deepEqual(await findDocFiles(root, '../escape/*.md'), [])
    assert.deepEqual(await findDocFiles(root, '../escape/secret.md'), [])
    assert.deepEqual(await findDocFiles(root, path.join(escape, 'secret.md')), [])
    assert.deepEqual(await findDocFiles(root, '.env'), [])

    const okDocs = await findDocFiles(root, 'notes.md')
    assert.equal(okDocs.length, 1)
  })
})

test('scanAiApp avoids quadratic ReDoS on pathological WEAK_SCORE and KARATE_EXACT lines', () => {
  const weakLine = 'openai\n' + 'expect(' + 'score '.repeat(20_000)
  const karateLine = 'openai\n' + 'match ' + 'content'.repeat(20_000)

  const t1 = performance.now()
  scanAiApp(weakLine)
  const d1 = performance.now() - t1
  assert.ok(d1 < 250, `WEAK_SCORE took ${d1.toFixed(1)} ms`)

  const t2 = performance.now()
  scanAiApp(karateLine)
  const d2 = performance.now() - t2
  assert.ok(d2 < 250, `KARATE_EXACT took ${d2.toFixed(1)} ms`)

  // Normal detection still works
  const normal = scanAiApp([
    'import OpenAI from "openai"',
    'expect(score).toBeGreaterThan(0)',
    'expect(response.text).toBe("This is definitely a very long exact LLM response string")',
    '* match response.content == "Another very long exact LLM output string for karate"'
  ].join('\n'))
  assert.ok(normal.some(i => i.rule === 'eval-without-baseline'))
  assert.equal(normal.filter(i => i.rule === 'nondeterministic-exact-match').length, 2)
})

test('parseJunitFile redacts Bearer tokens, passwords, and API keys inside failureMessage and failureDetail', async () => {
  await withTemp('tp-junit-redact-', async (dir) => {
    const bearer = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.Zq8vTr2LmP9xKd4w'
    const pw = 'SuperSecretPass987'
    const apiKey = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456'
    const xmlPath = path.join(dir, 'junit.xml')
    await writeFile(
      xmlPath,
      [
        '<testsuite name="api">',
        `  <testcase name="auth" classname="auth" time="0.1">`,
        `    <failure message="Unauthorized Bearer ${bearer} password=&quot;${pw}&quot;">`,
        `      Failed call https://api.test/x?api_key=${apiKey}&amp;ok=1 with Bearer ${bearer}`,
        `    </failure>`,
        '  </testcase>',
        '</testsuite>'
      ].join('\n')
    )

    const results = await parseJunitFile(xmlPath)
    assert.equal(results.length, 1)
    const msg = results[0].failureMessage ?? ''
    const detail = results[0].failureDetail ?? ''
    for (const leak of [bearer, pw, apiKey]) {
      assert.ok(!msg.includes(leak), `leaked ${leak} in failureMessage: ${msg}`)
      assert.ok(!detail.includes(leak), `leaked ${leak} in failureDetail: ${detail}`)
    }
  })
})

test('redactSecrets covers YAML, query params, header/auth calls, legacy sk-, new providers, PKCS8 PEM, and leading-/ base64', () => {
  const legacyOpenAi = 'sk-' + 'Ab12Cd34Ef56'.repeat(4) // 48 alnum chars
  const whsec = 'whsec_' + 'a1B2c3D4e5F6g7H8i9J0'
  const sendgrid = 'SG.' + 'a'.repeat(22) + '.' + 'b'.repeat(43)
  const pypi = 'pypi-' + 'a1B2c3D4e5'.repeat(5)
  const digitalOcean = 'dop_v1_' + 'a1b2c3d4'.repeat(8)
  const base64Slash = '/9j/4AAQSkZJRgABAQ+AAA=='

  const cases: Array<[string, string]> = [
    ['password: MyRealProdPassword123', 'MyRealProdPassword123'],
    ['  api_key: s3cr3tValu3', 's3cr3tValu3'],
    ['https://example.com/v1?api_key=MyApiKey98765&page=2', 'MyApiKey98765'],
    ['https://example.com/v1?foo=1&access_token=tok_abcDEF123456&bar=2', 'tok_abcDEF123456'],
    ['https://example.com/v1?foo=1&token=mySecretToken99', 'mySecretToken99'],
    ['https://example.com/v1?foo=1&secret=topSecretVal88', 'topSecretVal88'],
    ['https://example.com/v1?foo=1&sig=deadbeef123456', 'deadbeef123456'],
    ['https://example.com/v1?foo=1&signature=sigValue987654', 'sigValue987654'],
    ['https://example.com/v1?foo=1&password=UrlPassValue77', 'UrlPassValue77'],
    [".set('x-api-key', 'HeaderApiKeySecret')", 'HeaderApiKeySecret'],
    [".header('Authorization', 'RawAuthHeaderSecret')", 'RawAuthHeaderSecret'],
    [".auth().basic('admin', 'P@ssw0rd!')", 'P@ssw0rd!'],
    [".auth().oauth2('oauth2SecretTokenVal')", 'oauth2SecretTokenVal'],
    [`const k = '${legacyOpenAi}'`, legacyOpenAi],
    [`const w = '${whsec}'`, whsec],
    [`const sg = '${sendgrid}'`, sendgrid],
    [`const py = '${pypi}'`, pypi],
    [`const d = '${digitalOcean}'`, digitalOcean],
    [`const key = "-----BEGIN ENCRYPTED PRIVATE KEY-----\\n${'A'.repeat(40)}"`, 'A'.repeat(40)],
    [`const signing_key = 'SigningKeySecret99'`, 'SigningKeySecret99'],
    [`const encryption_key = 'EncryptKeySecret99'`, 'EncryptKeySecret99'],
    [`const master_key = 'MasterKeySecret99'`, 'MasterKeySecret99'],
    [`const access_key = 'AccessKeySecret99'`, 'AccessKeySecret99'],
    [`const cookie = 'session=SuperSecretCookie99'`, 'SuperSecretCookie99'],
    [`const apiKey = '${base64Slash}'`, base64Slash],
    [`const secret = '${'X'.repeat(800)}'`, 'X'.repeat(800)]
  ]

  for (const [input, secret] of cases) {
    const out = redactSecrets(input)
    assert.ok(!out.includes(secret), `expected redaction for:\n  ${input}\ngot:\n  ${out}`)
  }

  // Non-secrets stay untouched
  const kept = [
    'const tokenUrl = "/oauth/token"',
    'password: process.env.DB_PASSWORD',
    'password: ${DB_PASSWORD}',
    'password: https://vault.example.com/secret',
    'password: required for login',
    'password: string',
    'Authorization: `Bearer ${token}`'
  ]
  for (const line of kept) {
    assert.equal(redactSecrets(line), line, `should not redact: ${line}`)
  }
})

test('pushRun defensively redacts scenarioName, failureMessage, and failureDetail', async () => {
  const originalFetch = globalThis.fetch
  let capturedBody = ''
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = String(init?.body ?? '')
    return new Response(JSON.stringify({ runId: 'run-1' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const secret = 'Zq8vTr2LmP9xKd4wSecret'
    const results = [{
      file: '/proj/a.feature',
      issues: [{
        rule: 'karate-print-in-test',
        severity: 'warning' as const,
        message: 'msg',
        line: 1,
        category: 'hygiene',
        scenarioName: `login with Bearer ${secret}`
      }]
    }]
    await pushRun(results, {
      filesScanned: 1,
      totalIssues: 1,
      critical: 0,
      score: 95,
      details: computeScore({ tests: 1, files: 1, cleanFiles: 0, critical: 0, warning: 1, info: 0 })
    }, {
      url: 'https://api.example.com',
      projectSlug: 'proj',
      rootDir: '/proj',
      scenarioResults: [{
        suite: 's',
        name: 't',
        classname: null,
        status: 'fail',
        durationMs: 10,
        failureMessage: `password=${secret}`,
        failureDetail: `https://api.test?api_key=${secret}`
      }]
    })
    assert.ok(!capturedBody.includes(secret), `leaked secret in push payload: ${capturedBody}`)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('analyzeDirectory redacts scenarioName in Karate findings', async () => {
  await withTemp('tp-karate-redact-', async (dir) => {
    const secret = 'Zq8vTr2LmP9xKd4wKarate'
    await writeFile(
      path.join(dir, 'auth.feature'),
      [
        'Feature: auth',
        `Scenario: login with Bearer ${secret}`,
        "  Given url 'https://api.invalid/x'",
        "  * print 'hello'",
        '  When method get'
      ].join('\n')
    )
    const out = await analyzeDirectory(dir)
    const serialized = JSON.stringify(out.results)
    assert.ok(!serialized.includes(secret), `leaked secret in analyzeDirectory results: ${serialized}`)
  })
})

test('analyzeDirectory redacts secrets in onlyFiles and checks rootBoundary for onlyFiles', async () => {
  await withTemp('tp-only-bound-', async (parent) => {
    const workspace = path.join(parent, 'workspace')
    const outside = path.join(parent, 'outside')
    await mkdir(workspace, { recursive: true })
    await mkdir(outside, { recursive: true })
    const local = path.join(workspace, 'a.spec.ts')
    const ext = path.join(outside, 'b.spec.ts')
    await writeFile(local, "import { test } from '@playwright/test'\ntest('ok', async () => {})\n")
    await writeFile(ext, "import { test } from '@playwright/test'\ntest('ext', async () => {})\n")

    const out = await analyzeDirectory(workspace, { onlyFiles: [local, ext], rootBoundary: workspace })
    assert.deepEqual(out.results.map(r => path.basename(r.file)), ['a.spec.ts'])
  })
})

test('top-level symlinked dir pointing outside rootBoundary returns empty results and null configDir', async () => {
  await withTemp('tp-top-sym-', async (parent) => {
    const workspace = path.join(parent, 'workspace')
    const outside = path.join(parent, 'outside')
    await mkdir(workspace, { recursive: true })
    await mkdir(path.join(outside, '.testpulse'), { recursive: true })
    await writeFile(path.join(outside, '.testpulse', 'config.json'), JSON.stringify({ scanUnitTests: true }))
    await writeFile(
      path.join(outside, 'leak.spec.ts'),
      "import { test } from '@playwright/test'\ntest('leak', async ({ page }) => { await page.waitForTimeout(100) })\n"
    )
    const linkDir = path.join(workspace, 'evil-link')
    await symlink(outside, linkDir)

    const outcome = await analyzeDirectory(linkDir, { rootBoundary: workspace })
    assert.deepEqual(outcome.results, [])
    assert.equal(outcome.config.configDir, null)
    assert.equal(outcome.config.config, null)
  })
})

test('loadConfig ignores symlinked .testpulse dir and symlinked config.json escaping stopAt', async () => {
  await withTemp('tp-cfg-sym-', async (parent) => {
    const workspaceA = path.join(parent, 'workspaceA')
    const workspaceB = path.join(parent, 'workspaceB')
    const outside = path.join(parent, 'outside')
    await mkdir(path.join(outside, '.testpulse'), { recursive: true })
    await writeFile(path.join(outside, '.testpulse', 'config.json'), JSON.stringify({ scanUnitTests: true }))

    // Case 1: symlinked .testpulse directory escaping stopAt
    await mkdir(workspaceA, { recursive: true })
    await symlink(path.join(outside, '.testpulse'), path.join(workspaceA, '.testpulse'))
    const resA = await loadConfig(workspaceA, { stopAt: workspaceA })
    assert.equal(resA.configDir, null)
    assert.equal(resA.config, null)

    // Case 2: real .testpulse directory containing symlinked config.json escaping stopAt
    await mkdir(path.join(workspaceB, '.testpulse'), { recursive: true })
    await symlink(path.join(outside, '.testpulse', 'config.json'), path.join(workspaceB, '.testpulse', 'config.json'))
    const resB = await loadConfig(workspaceB, { stopAt: workspaceB })
    assert.equal(resB.configDir, null)
    assert.equal(resB.config, null)

    // Case 3: real ignores.json alongside symlinked config.json escaping stopAt
    await writeFile(path.join(workspaceB, '.testpulse', 'ignores.json'), JSON.stringify({ version: 1, ignores: [] }))
    const resC = await loadConfig(workspaceB, { stopAt: workspaceB })
    assert.equal(resC.config, null)
    assert.ok(resC.ignores !== null)
  })
})

test('loadConfig handles mixed symlinked vs canonical startDir/stopAt inside boundary', async () => {
  await withTemp('tp-cfg-real-', async (parent) => {
    const workspace = path.join(parent, 'workspace')
    const sub = path.join(workspace, 'apps', 'web')
    await mkdir(path.join(workspace, '.testpulse'), { recursive: true })
    await mkdir(sub, { recursive: true })
    await writeFile(path.join(workspace, '.testpulse', 'config.json'), JSON.stringify({ scanUnitTests: true }))

    const wsAlias = path.join(parent, 'ws-alias')
    await symlink(workspace, wsAlias)
    const canonicalWs = await realpath(workspace)
    const canonicalSub = await realpath(sub)

    const fromAlias = await loadConfig(path.join(wsAlias, 'apps', 'web'), { stopAt: canonicalWs })
    assert.equal(fromAlias.config?.scanUnitTests, true)

    const toAlias = await loadConfig(canonicalSub, { stopAt: wsAlias })
    assert.equal(toAlias.config?.scanUnitTests, true)
  })
})

test('findJunitFiles returns [] for glob through symlinked subdir escaping rootDir', async () => {
  await withTemp('tp-junit-sym-', async (parent) => {
    const root = path.join(parent, 'root')
    const outside = path.join(parent, 'outside')
    await mkdir(root, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, 'r.xml'), '<testsuite name="x"/>')
    await symlink(outside, path.join(root, 'link'))

    assert.deepEqual(await findJunitFiles(root, 'link/*.xml'), [])
  })
})

test('scanAiApp stays linear (< 250 ms) on pathological line shorter than 4000 chars', () => {
  const shortWeakLine = 'openai\n' + 'expect(' + 'score '.repeat(500)
  assert.ok(shortWeakLine.length < 4000)

  const t0 = performance.now()
  scanAiApp(shortWeakLine)
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 250, `short WEAK_SCORE line took ${elapsed.toFixed(1)} ms`)
})

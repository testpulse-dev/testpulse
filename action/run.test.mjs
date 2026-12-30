import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { codeBlock, escapeWorkflowCommand, main, parseInputs, renderSecurityCoverageMarkdown, withoutSecrets } from './run.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliPkgVersion = JSON.parse(readFileSync(path.join(repoRoot, 'packages', 'cli', 'package.json'), 'utf-8')).version

const report = (score, criticals) => ({ score, files: [{ file: 'a.spec.ts', issues: [...Array(criticals).fill({ rule: 'no-assertion', severity: 'critical' }), { rule: 'x', severity: 'warning' }] }] })

const defaultSecReport = ({ coveragePct = 50, gaps = [{ check: 'missing-unauthenticated-test', severity: 'critical', verb: 'POST', path: '/orders', detail: 'no 401' }] } = {}) => ({
  coveragePct,
  satisfiedChecks: 1,
  applicableChecks: 2,
  rows: [
    {
      verb: 'POST',
      path: '/orders',
      secured: true,
      covered: { happy: true, unauth: false, forbidden: false, 'cross-user': false, 'invalid-input': true },
      applicable: { unauth: true, forbidden: false, 'cross-user': false, 'invalid-input': true },
      testedAt: []
    }
  ],
  gaps
})

/** Fake runner: records every call, answers npm install, and writes JSON / SARIF files requested by flags. */
function fakes({ score = 80, criticals = 0, installCode = 0, secReport = defaultSecReport() } = {}) {
  const calls = []
  const run = (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === 'npm') return { code: installCode, stdout: '', stderr: installCode ? 'E404 not found' : '' }

    const isSecurity = args[1] === 'security-coverage'
    if (isSecurity) {
      const o = args.indexOf('--output')
      if (o >= 0) writeFileSync(args[o + 1], JSON.stringify(secReport))
      const s = args.indexOf('--sarif-output')
      if (s >= 0) writeFileSync(args[s + 1], JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'Testpulse Security Coverage' } }, results: [] }] }))
      return { code: 0, stdout: '', stderr: '' }
    }

    const j = args.indexOf('--json-output')
    if (j >= 0) writeFileSync(args[j + 1], JSON.stringify(report(score, criticals)))
    const s = args.indexOf('--sarif-output')
    if (s >= 0) writeFileSync(args[s + 1], JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'Testpulse' } }, results: [] }] }))
    return { code: 0, stdout: `Quality score: ${score}/100\n`, stderr: '' }
  }
  const lines = []
  const files = new Map()
  const write = (f, t) => files.set(f, (files.get(f) ?? '') + t)
  return { calls, lines, files, deps: { run, out: l => lines.push(l), write, tmp: mkdtempSync(path.join(os.tmpdir(), 'tp-act-')) } }
}

test('inputs are validated: option injection, bad numbers, bad refs, bad versions, half-configured push, security inputs', () => {
  assert.throws(() => parseInputs({ TP_PATH: '--evil' }), /must not start/)
  assert.throws(() => parseInputs({ TP_OPENAPI: '--evil' }), /openapi must not start/)
  for (const bad of ['abc', '101', '-1', '1.5']) assert.throws(() => parseInputs({ TP_MIN_SCORE: bad }), /min-score/, bad)
  for (const bad of ['abc', '101', '-1', '1.5']) assert.throws(() => parseInputs({ TP_MIN_SECURITY_COVERAGE: bad }), /min-security-coverage/, bad)
  for (const bad of ['error', 'info', 'high']) assert.throws(() => parseInputs({ TP_FAIL_ON_SECURITY_GAP: bad }), /fail-on-security-gap/, bad)
  for (const bad of ['$(id)', 'a;b', 'x y']) assert.throws(() => parseInputs({ TP_CHANGED_SINCE: bad }), /plain git ref/, bad)
  for (const bad of ['1.0.0; rm -rf /', '$(x)', 'a b']) assert.throws(() => parseInputs({ TP_VERSION: bad }), /testpulse-version/, bad)
  assert.throws(() => parseInputs({ TP_API_URL: 'https://x.example' }), /together/)
  assert.throws(() => parseInputs({ TP_API_URL: 'http://x.example', TP_PROJECT: 'p' }), /https/)
  assert.deepEqual([parseInputs({}).path, parseInputs({}).failOnCritical, parseInputs({}).version], ['.', true, cliPkgVersion])
  assert.equal(parseInputs({ TP_VERSION: 'latest' }).version, 'latest')
  assert.equal(parseInputs({ TP_FAIL_ON_SECURITY_GAP: 'critical', TP_MIN_SECURITY_COVERAGE: '75' }).minSecurityCoverage, 75)
})

test('invalid input fails the run before anything is installed or executed', async () => {
  const f = fakes()
  const s = await main({ TP_MIN_SCORE: 'abc' }, f.deps)
  assert.equal(s.exitCode, 1); assert.equal(f.calls.length, 0)
  assert.ok(f.lines.some(l => l.startsWith('::error::') && l.includes('min-score')))
})

test('clean run: single CLI pass exposes score/critical, writes summary and outputs, exits 0', async () => {
  const f = fakes({ score: 92, criticals: 0 })
  const env = { TP_PATH: 'e2e', TP_VERSION: '^0.6', GITHUB_OUTPUT: '/out', GITHUB_STEP_SUMMARY: '/sum' }
  const s = await main(env, f.deps)
  assert.equal(s.exitCode, 0)
  assert.deepEqual(s.outputs, { score: '92', critical: '0' })
  assert.deepEqual(f.calls[0].args.slice(-1), ['testpulse@^0.6'])
  const cliCalls = f.calls.filter(c => c.cmd !== 'npm')
  assert.equal(cliCalls.length, 1, 'analysis must run in a single CLI invocation')
  assert.match(f.files.get('/out'), /score=92\ncritical=0\n/)
  assert.match(f.files.get('/sum'), /quality score 92\/100/)
})

test('gating: fail-on-critical (default on, can be turned off) and min-score', async () => {
  assert.equal((await main({}, fakes({ criticals: 2 }).deps)).exitCode, 1)
  assert.equal((await main({ TP_FAIL_ON_CRITICAL: 'false' }, fakes({ criticals: 2 }).deps)).exitCode, 0)
  assert.equal((await main({ TP_MIN_SCORE: '70', TP_FAIL_ON_CRITICAL: 'false' }, fakes({ score: 60 }).deps)).exitCode, 1)
  assert.equal((await main({ TP_MIN_SCORE: '70', TP_FAIL_ON_CRITICAL: 'false' }, fakes({ score: 70 }).deps)).exitCode, 0)
})

test('install failure is reported, not swallowed', async () => {
  const f = fakes({ installCode: 1 })
  const s = await main({ TP_VERSION: '9.9.9' }, f.deps)
  assert.equal(s.exitCode, 1)
  assert.ok(f.lines.some(l => l.includes('could not install testpulse@9.9.9')))
})

test('single-pass CLI carries --push, --json-output, and --sarif-output once; token stays out of argv', async () => {
  const f = fakes()
  const state = await main({
    TP_API_URL: 'https://tp.example',
    TP_PROJECT: 'proj',
    TP_TOKEN: 'secret-token',
    TP_UPLOAD_SARIF: 'true',
    TP_CHANGED_SINCE: 'origin/main',
    TP_JUNIT: 'r/*.xml'
  }, f.deps)
  const cliCalls = f.calls.filter(c => c.cmd !== 'npm')
  assert.equal(cliCalls.length, 1, 'text + json + sarif + push must execute in ONE CLI run')
  const args = cliCalls[0].args
  assert.ok(args.includes('--push') && args.includes('--project'))
  assert.ok(args.includes('--json-output') && args.includes('--sarif-output'))
  assert.ok(args.includes('--changed-since') && args.includes('--junit'))
  assert.ok(!args.some(a => a.includes('secret-token')))
  assert.ok(state.outputs['sarif-file'])
})

test('openapi input runs security-coverage, embeds Markdown table in summary & PR comment, merges SARIF, and enforces gates', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-sec-ev-'))
  const event = path.join(dir, 'event.json')
  writeFileSync(event, JSON.stringify({ pull_request: { number: 12 } }))
  const posted = []
  const fetch = async (_url, opts = {}) => {
    if (!opts.method) return { ok: true, status: 200, json: async () => [] }
    posted.push(JSON.parse(opts.body).body)
    return { ok: true, status: 201, json: async () => ({}) }
  }

  const f = fakes({ score: 95, criticals: 0, secReport: defaultSecReport({ coveragePct: 50 }) })
  const state = await main({
    TP_PATH: 'tests',
    TP_OPENAPI: 'openapi.yaml',
    TP_UPLOAD_SARIF: 'true',
    TP_MIN_SECURITY_COVERAGE: '70',
    TP_FAIL_ON_SECURITY_GAP: 'critical',
    TP_CHANGED_SINCE: 'origin/main',
    GITHUB_STEP_SUMMARY: '/sum',
    GITHUB_OUTPUT: '/out',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: event,
    GITHUB_TOKEN: 'tok',
    GITHUB_REPOSITORY: 'org/repo'
  }, { ...f.deps, fetch })

  assert.equal(state.exitCode, 1, 'should fail on min-security-coverage and critical gap')
  assert.equal(state.outputs['security-coverage'], '50')
  assert.equal(state.outputs['security-gaps'], '1')

  // Summary and PR comment both contain the security coverage Markdown table
  for (const body of [f.files.get('/sum'), posted[0]]) {
    assert.match(body, /Security coverage: 50%/)
    assert.match(body, /\| ENDPOINT \| AUTH \| 401 \| 403 \| BOLA \| INPUT \|/)
    assert.match(body, /`POST \/orders`/)
  }

  // Merged SARIF contains both runs (Testpulse + Testpulse Security Coverage)
  const mergedSarif = JSON.parse(readFileSync(state.outputs['sarif-file'], 'utf-8'))
  assert.equal(mergedSarif.runs.length, 2)
  assert.equal(mergedSarif.runs[1].tool.driver.name, 'Testpulse Security Coverage')

  // security-coverage receives --openapi-base when changed-since is set
  const secCall = f.calls.find(c => c.args[1] === 'security-coverage')
  assert.ok(secCall)
  assert.ok(secCall.args.includes('--openapi-base') && secCall.args.includes('origin/main'))

  // Passing thresholds exit 0
  const passF = fakes({ score: 95, criticals: 0, secReport: defaultSecReport({ coveragePct: 80, gaps: [{ check: 'undocumented-endpoint-tested', severity: 'info', verb: 'GET', path: '/x', detail: 'x' }] }) })
  const passState = await main({
    TP_PATH: 'tests',
    TP_OPENAPI: 'openapi.yaml',
    TP_MIN_SECURITY_COVERAGE: '70',
    TP_FAIL_ON_SECURITY_GAP: 'warning'
  }, passF.deps)
  assert.equal(passState.exitCode, 0)

  // Pipe and backslash escaping in Markdown table
  const md = renderSecurityCoverageMarkdown({
    coveragePct: 100,
    satisfiedChecks: 1,
    applicableChecks: 1,
    rows: [
      { verb: 'GET', path: '/a|b`c', secured: false, covered: {}, applicable: {} },
      { verb: 'GET', path: '/a\\|b', secured: false, covered: {}, applicable: {} }
    ],
    gaps: []
  })
  assert.match(md, /GET \/a\\\|b'c/)
  assert.match(md, /GET \/a\\\\\\\|b/)
})

test('PR comment is created once and then updated in place; read-only tokens only warn', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-ev-'))
  const event = path.join(dir, 'event.json'); writeFileSync(event, JSON.stringify({ pull_request: { number: 7 } }))
  const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }
  const calls = []
  const mk = (existing, writeStatus = 201) => async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', body: opts.body })
    if (!opts.method) return { ok: true, status: 200, json: async () => existing }
    return { ok: writeStatus < 300, status: writeStatus, json: async () => ({}) }
  }
  let f = fakes()
  await main(env, { ...f.deps, fetch: mk([]) })
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST'])
  assert.match(calls[1].body, /testpulse-report/)
  calls.length = 0; f = fakes()
  await main(env, { ...f.deps, fetch: mk([{ id: 98, user: { type: 'User' }, body: '<!-- testpulse-report -->\nsomeone else' }, { id: 99, user: { type: 'Bot' }, body: '<!-- testpulse-report -->\nold' }]) })
  assert.deepEqual(calls.map(c => `${c.method} ${c.url.split('/').slice(-2).join('/')}`), ['GET 7/comments?per_page=100', 'PATCH comments/99'])
  calls.length = 0; f = fakes()
  const forked = await main(env, { ...f.deps, fetch: async () => ({ ok: false, status: 403, json: async () => ({}) }) })
  assert.equal(forked.exitCode, 0, 'a read-only fork token must not fail the check')
  assert.ok(f.lines.some(l => l.startsWith('::warning::')))
  calls.length = 0; f = fakes()
  await main({ ...env, TP_COMMENT_ON_PR: 'false' }, { ...f.deps, fetch: mk([]) })
  assert.equal(calls.length, 0)
  await main({ ...env, GITHUB_EVENT_NAME: 'push' }, { ...fakes().deps, fetch: mk([]) })
  assert.equal(calls.length, 0, 'no comment outside pull requests')
})

test('hostile analyzer output cannot issue workflow commands or escape the comment code block', async () => {
  const hostile = 'x\n::error file=README.md::injected\n````\n@someone\n'
  const f = fakes()
  const run = (cmd, args) => {
    const r = f.deps.run(cmd, args)
    return cmd !== 'npm' ? { ...r, stdout: hostile } : r
  }
  await main({ GITHUB_STEP_SUMMARY: '/sum' }, { ...f.deps, run })
  const stop = f.lines.findIndex(l => l.startsWith('::stop-commands::'))
  const resume = f.lines.indexOf(`::${f.lines[stop].split('::')[2]}::`)
  const injected = f.lines.findIndex(l => l.includes('injected'))
  assert.ok(stop >= 0 && stop < injected && injected < resume, f.lines.join('\n'))
  assert.match(f.files.get('/sum'), /\n`````\nx\n[\s\S]*@someone\n`````\n/)
})

test('npm install runs without scripts, and neither it nor the CLI sees the repository token', async () => {
  const f = fakes()
  const seen = []
  process.env.GITHUB_TOKEN = 'ghs-test'
  process.env.AWS_SECRET_ACCESS_KEY = 'aws-super-secret'
  process.env.ANTHROPIC_API_KEY = 'sk-ant-secret'
  try {
    await main({ TP_TOKEN: 'push-token' }, { ...f.deps, run: (cmd, args, opts) => { seen.push({ cmd, args, env: opts.env }); return f.deps.run(cmd, args) } })
  } finally {
    delete process.env.GITHUB_TOKEN
    delete process.env.AWS_SECRET_ACCESS_KEY
    delete process.env.ANTHROPIC_API_KEY
  }
  assert.ok(seen[0].args.includes('--ignore-scripts'))
  for (const c of seen) {
    assert.equal(c.env.GITHUB_TOKEN, undefined)
    assert.equal(c.env.AWS_SECRET_ACCESS_KEY, undefined)
    assert.equal(c.env.ANTHROPIC_API_KEY, undefined)
  }
  assert.equal(seen[0].env.TESTPULSE_TOKEN, undefined)
  assert.equal(seen[1].env.TESTPULSE_TOKEN, undefined, 'TESTPULSE_TOKEN must not be forwarded when TP_API_URL is empty')
  assert.equal(withoutSecrets({ PATH: '/bin', MY_SECRET: 'x', GITHUB_SHA: 'abc' }).MY_SECRET, undefined)
  assert.equal(withoutSecrets({ PATH: '/bin', MY_SECRET: 'x', GITHUB_SHA: 'abc' }).GITHUB_SHA, 'abc')
})

test('F4: codeBlock resets fence length under tight limit so output never exceeds limit', () => {
  const rendered = codeBlock('``````````', 8).join('\n')
  assert.ok(rendered.length <= 8, `expected <= 8 chars, got ${rendered.length}: ${JSON.stringify(rendered)}`)
  assert.equal(rendered, '```\n\n```')
})

test('path rejects CLI subcommand collisions, workflow commands are escaped, and TP_LOCAL_CLI skips npm install', async () => {
  assert.throws(() => parseInputs({ TP_PATH: 'judge' }), /collides with a CLI subcommand/)
  assert.throws(() => parseInputs({ TP_PATH: 'mcp' }), /collides with a CLI subcommand/)
  assert.throws(() => parseInputs({ TP_PATH: 'baseline' }), /collides with a CLI subcommand/)
  assert.throws(() => parseInputs({ TP_PATH: 'init' }), /collides with a CLI subcommand/)
  assert.equal(parseInputs({ TP_PATH: './judge' }).path, './judge')

  assert.equal(escapeWorkflowCommand('100%\r\n::error::bad'), '100%25%0D%0A::error::bad')

  const f = fakes({ score: 95, criticals: 0 })
  const s = await main({ TP_LOCAL_CLI: '/local/dist/index.js', TP_PATH: 'examples' }, f.deps)
  assert.equal(s.exitCode, 0)
  assert.ok(f.calls.every(c => c.cmd !== 'npm'), 'TP_LOCAL_CLI must skip npm install')
  assert.equal(f.calls[0].args[0], '/local/dist/index.js')
})

test('PR comments support GITHUB_API_URL and pagination via Link header', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-ev-page-'))
  const event = path.join(dir, 'event.json')
  writeFileSync(event, JSON.stringify({ pull_request: { number: 42 } }))
  const env = {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: event,
    GITHUB_TOKEN: 't',
    GITHUB_REPOSITORY: 'org/repo',
    GITHUB_API_URL: 'https://ghe.example/api/v3'
  }
  const calls = []
  const fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET' })
    if (!opts.method && !url.includes('page=2')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ link: '<https://ghe.example/api/v3/repos/org/repo/issues/42/comments?per_page=100&page=2>; rel="next"' }),
        json: async () => [{ id: 1, user: { type: 'User' }, body: 'hi' }]
      }
    }
    if (!opts.method && url.includes('page=2')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => [{ id: 77, user: { type: 'Bot' }, body: '<!-- testpulse-report -->\nold' }]
      }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  const f = fakes({ score: 90, criticals: 0 })
  await main(env, { ...f.deps, fetch })
  assert.deepEqual(calls, [
    { url: 'https://ghe.example/api/v3/repos/org/repo/issues/42/comments?per_page=100', method: 'GET' },
    { url: 'https://ghe.example/api/v3/repos/org/repo/issues/42/comments?per_page=100&page=2', method: 'GET' },
    { url: 'https://ghe.example/api/v3/repos/org/repo/issues/comments/77', method: 'PATCH' }
  ])
})

test('security-coverage exit failure and bad JSON still flush main outputs, summary, and PR comment before exiting 1', async () => {
  for (const mode of ['nonzero', 'bad-json']) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-sec-fail-'))
    try {
      const event = path.join(dir, 'event.json')
      writeFileSync(event, JSON.stringify({ pull_request: { number: 15 } }))
      const posted = []
      const fetch = async (_url, opts = {}) => {
        if (!opts.method) return { ok: true, status: 200, json: async () => [] }
        posted.push(JSON.parse(opts.body).body)
        return { ok: true, status: 201, json: async () => ({}) }
      }
      const f = fakes({ score: 88, criticals: 0 })
      const run = (cmd, args) => {
        if (cmd !== 'npm' && args[1] === 'security-coverage') {
          if (mode === 'bad-json') {
            const o = args.indexOf('--output')
            if (o >= 0) writeFileSync(args[o + 1], '{not valid json')
            return { code: 0, stdout: '', stderr: '' }
          }
          return { code: 2, stdout: '', stderr: 'invalid spec' }
        }
        return f.deps.run(cmd, args)
      }
      const state = await main({
        TP_PATH: 'tests',
        TP_OPENAPI: 'openapi.yaml',
        TP_UPLOAD_SARIF: 'true',
        GITHUB_OUTPUT: '/out',
        GITHUB_STEP_SUMMARY: '/sum',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: event,
        GITHUB_TOKEN: 'tok',
        GITHUB_REPOSITORY: 'org/repo'
      }, { ...f.deps, run, fetch })

      assert.equal(state.exitCode, 1, mode)
      assert.equal(state.outputs.score, '88', mode)
      assert.equal(state.outputs.critical, '0', mode)
      assert.ok(state.outputs['sarif-file'], mode)
      assert.match(f.files.get('/out') ?? '', /score=88\ncritical=0\nsarif-file=/, mode)
      assert.match(f.files.get('/sum') ?? '', /quality score 88\/100/, mode)
      assert.match(f.files.get('/sum') ?? '', /security-coverage/i, mode)
      assert.equal(posted.length, 1, mode)
      assert.match(posted[0], /quality score 88\/100/, mode)
      assert.match(posted[0], /security-coverage/i, mode)
      if (mode === 'nonzero') {
        const stop = f.lines.findLastIndex(l => l.startsWith('::stop-commands::'))
        const token = stop >= 0 ? f.lines[stop].split('::')[2] : ''
        const resume = token ? f.lines.indexOf(`::${token}::`, stop + 1) : -1
        const diag = f.lines.findIndex(l => l.includes('invalid spec'))
        assert.ok(stop >= 0 && stop < diag && diag < resume, `expected secRun stderr wrapped in ::stop-commands::, got:\n${f.lines.join('\n')}`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('PR comment body is strictly <= 65536 chars with 100-row OpenAPI table and 60000-char CLI stdout', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-size-'))
  try {
    const event = path.join(dir, 'event.json')
    writeFileSync(event, JSON.stringify({ pull_request: { number: 21 } }))
    const posted = []
    const fetch = async (_url, opts = {}) => {
      if (!opts.method) return { ok: true, status: 200, json: async () => [] }
      posted.push(JSON.parse(opts.body).body)
      return { ok: true, status: 201, json: async () => ({}) }
    }
    const bigSecReport = {
      coveragePct: 40,
      satisfiedChecks: 40,
      applicableChecks: 100,
      rows: Array.from({ length: 100 }, (_, idx) => ({
        verb: 'GET',
        path: `/api/v1/resources/${idx}/${'segment-'.repeat(10)}item`,
        secured: true,
        covered: { unauth: idx % 2 === 0, forbidden: false, 'cross-user': false, 'invalid-input': true },
        applicable: { unauth: true, forbidden: true, 'cross-user': true, 'invalid-input': true }
      })),
      gaps: [{ check: 'missing-forbidden-test', severity: 'warning', verb: 'GET', path: '/x', detail: 'd' }]
    }
    const f = fakes({ score: 75, criticals: 0, secReport: bigSecReport })
    const hugeStdout = 'x'.repeat(60_000)
    const run = (cmd, args) => {
      const r = f.deps.run(cmd, args)
      return cmd !== 'npm' && args[1] !== 'security-coverage' ? { ...r, stdout: hugeStdout } : r
    }
    const state = await main({
      TP_OPENAPI: 'openapi.yaml',
      GITHUB_STEP_SUMMARY: '/sum',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: event,
      GITHUB_TOKEN: 'tok',
      GITHUB_REPOSITORY: 'org/repo'
    }, { ...f.deps, run, fetch })

    assert.equal(state.exitCode, 0)
    assert.equal(posted.length, 1)
    assert.ok(posted[0].length <= 65_536, `expected <= 65536 chars, got ${posted[0].length}`)
    assert.match(posted[0], /Security coverage: 40%/)
    assert.match(posted[0], /output truncated/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('main(env) passes allowlisted env from the provided env object, not global process.env', async () => {
  const f = fakes()
  const seen = []
  const prevSha = process.env.GITHUB_SHA
  const prevPath = process.env.PATH
  process.env.GITHUB_SHA = 'global-sha-must-not-leak'
  process.env.PATH = '/global-path'
  try {
    await main({
      PATH: '/injected-path',
      GITHUB_SHA: 'injected-sha',
      GITHUB_TOKEN: 'env-secret',
      TP_API_URL: 'https://tp.example',
      TP_PROJECT: 'proj',
      TP_TOKEN: 'push-token'
    }, {
      ...f.deps,
      run: (cmd, args, opts) => {
        seen.push({ cmd, env: opts.env })
        return f.deps.run(cmd, args)
      }
    })
  } finally {
    if (prevSha === undefined) delete process.env.GITHUB_SHA
    else process.env.GITHUB_SHA = prevSha
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
  }
  assert.equal(seen[0].env.GITHUB_SHA, 'injected-sha')
  assert.equal(seen[0].env.PATH, '/injected-path')
  assert.equal(seen[0].env.GITHUB_TOKEN, undefined)
  assert.equal(seen[1].env.GITHUB_SHA, 'injected-sha')
  assert.equal(seen[1].env.TESTPULSE_TOKEN, 'push-token')
  assert.equal(seen[1].env.GITHUB_TOKEN, undefined)
})

test('parseInputs rejects leading dashes in changedSince/junit/project, invalid apiUrl, and missing TP_TOKEN', () => {
  assert.throws(() => parseInputs({ TP_CHANGED_SINCE: '--output=/tmp/x' }), /plain git ref/)
  assert.throws(() => parseInputs({ TP_JUNIT: '--evil' }), /junit must not start/)
  assert.throws(() => parseInputs({ TP_API_URL: 'https://tp.example', TP_PROJECT: '--evil', TP_TOKEN: 'tok' }), /project must not start/)
  assert.throws(() => parseInputs({ TP_API_URL: 'https://not a url', TP_PROJECT: 'p', TP_TOKEN: 'tok' }), /api-url/)
  assert.throws(() => parseInputs({ TP_API_URL: 'https://tp.example', TP_PROJECT: 'p' }), /token/i)
  assert.equal(parseInputs({ TP_API_URL: 'https://tp.example', TP_PROJECT: 'p', TP_TOKEN: 'tok' }).apiUrl, 'https://tp.example')
})

test('upsertComment rejects cross-origin Link rel="next", sets timeout signal, and handles non-array JSON safely', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-link-'))
  try {
    const event = path.join(dir, 'event.json')
    writeFileSync(event, JSON.stringify({ pull_request: { number: 33 } }))
    const env = {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: event,
      GITHUB_TOKEN: 'super-secret-gh-token',
      GITHUB_REPOSITORY: 'org/repo',
      GITHUB_API_URL: 'https://api.github.com'
    }

    const seen = []
    const f1 = fakes()
    const state1 = await main(env, {
      ...f1.deps,
      fetch: async (url, opts = {}) => {
        seen.push({ url, signal: opts.signal, auth: opts.headers?.authorization })
        if (!opts.method) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ link: '<https://evil.example/steal?page=2>; rel="next"' }),
            json: async () => [{ id: 1, user: { type: 'User' }, body: 'hi' }]
          }
        }
        return { ok: true, status: 201, json: async () => ({}) }
      }
    })
    assert.equal(state1.exitCode, 0)
    assert.ok(!seen.some(c => c.url.includes('evil.example')), 'must never follow cross-origin Link header')
    assert.ok(seen.every(c => c.signal instanceof AbortSignal), 'every fetch call must pass an AbortSignal timeout')
    assert.ok(f1.lines.some(l => l.startsWith('::warning::') && l.includes('cross-origin')))

    const f2 = fakes()
    const state2 = await main(env, {
      ...f2.deps,
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ message: 'unexpected object' })
      })
    })
    assert.equal(state2.exitCode, 0)
    assert.ok(f2.lines.some(l => l.startsWith('::warning::')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('temp dir cleanup deletes node_modules while preserving sarif-file when uploadSarif is true, and removes all when false', async () => {
  const createdTmps = []
  const mkRunner = () => (cmd, args) => {
    if (cmd === 'npm') {
      const pIdx = args.indexOf('--prefix')
      const tmpDir = args[pIdx + 1]
      createdTmps.push(tmpDir)
      mkdirSync(path.join(tmpDir, 'node_modules', 'testpulse', 'dist'), { recursive: true })
      writeFileSync(path.join(tmpDir, 'node_modules', 'testpulse', 'dist', 'index.js'), '')
      writeFileSync(path.join(tmpDir, 'package.json'), '{}')
      writeFileSync(path.join(tmpDir, 'package-lock.json'), '{}')
      return { code: 0, stdout: '', stderr: '' }
    }
    const j = args.indexOf('--json-output')
    if (j >= 0) writeFileSync(args[j + 1], JSON.stringify(report(90, 0)))
    const s = args.indexOf('--sarif-output')
    if (s >= 0) writeFileSync(args[s + 1], JSON.stringify({ version: '2.1.0', runs: [] }))
    return { code: 0, stdout: 'Quality score: 90/100\n', stderr: '' }
  }

  // Case 1: uploadSarif = true -> sarif-file survives, node_modules and intermediates deleted
  const s1 = await main({ TP_UPLOAD_SARIF: 'true' }, { run: mkRunner(), out: () => {}, write: () => {} })
  const tmp1 = createdTmps[0]
  try {
    assert.equal(s1.exitCode, 0)
    assert.ok(s1.outputs['sarif-file'])
    assert.ok(existsSync(s1.outputs['sarif-file']), 'sarif-file must be preserved for upload-sarif step')
    assert.ok(!existsSync(path.join(tmp1, 'node_modules')), 'node_modules must be removed')
    assert.ok(!existsSync(path.join(tmp1, 'result.json')), 'intermediate result.json must be removed')
    assert.ok(!existsSync(path.join(tmp1, 'package.json')), 'package.json must be removed')
    assert.ok(!existsSync(path.join(tmp1, 'package-lock.json')), 'package-lock.json must be removed')
  } finally {
    if (tmp1) rmSync(tmp1, { recursive: true, force: true })
  }

  // Case 2: uploadSarif = false -> entire temp dir deleted
  const s2 = await main({ TP_UPLOAD_SARIF: 'false' }, { run: mkRunner(), out: () => {}, write: () => {} })
  const tmp2 = createdTmps[1]
  assert.equal(s2.exitCode, 0)
  assert.ok(!existsSync(tmp2), 'entire temp dir must be removed when uploadSarif is false')
})

test('main CLI non-zero exit codes (1 critical findings, 2 usage/config error) propagate cleanly', async () => {
  for (const code of [1, 2]) {
    const f = fakes()
    const run = (cmd, args) => {
      f.calls.push({ cmd, args })
      if (cmd === 'npm') return { code: 0, stdout: '', stderr: '' }
      return { code, stdout: `stdout for exit ${code}`, stderr: `stderr for exit ${code}` }
    }
    const state = await main({ TP_OPENAPI: 'openapi.yaml' }, { ...f.deps, run })
    assert.equal(state.exitCode, 1, `CLI exit ${code} must fail the action`)
    assert.ok(f.lines.some(l => l === `::error::testpulse exited with ${code}`), `expected exit ${code} error line`)
    assert.equal(f.calls.filter(c => c.cmd !== 'npm').length, 1, 'must stop before running security-coverage')
    const stop = f.lines.findIndex(l => l.startsWith('::stop-commands::'))
    const diag = f.lines.findIndex(l => l.includes(`stderr for exit ${code}`))
    assert.ok(stop >= 0 && diag > stop, 'CLI diagnostic output must be wrapped in ::stop-commands::')
  }
})

test('corrupt or missing result.json fails cleanly without unhandled throw', async () => {
  for (const mode of ['corrupt', 'missing']) {
    const f = fakes()
    const run = (cmd, args) => {
      if (cmd === 'npm') return { code: 0, stdout: '', stderr: '' }
      if (mode === 'corrupt') {
        const j = args.indexOf('--json-output')
        if (j >= 0) writeFileSync(args[j + 1], '{not valid json')
      }
      return { code: 0, stdout: 'Quality score: 90/100\n', stderr: '' }
    }
    const state = await main({}, { ...f.deps, run })
    assert.equal(state.exitCode, 1, mode)
    assert.ok(f.lines.some(l => l === '::error::could not read the analysis result'), mode)
  }
})

test('mergeSarifFiles handles malformed, schema-invalid, and missing security SARIF without failing the run', async () => {
  for (const mode of ['malformed-json', 'missing-runs', 'missing-file']) {
    const f = fakes({ score: 92, criticals: 0, secReport: defaultSecReport({ coveragePct: 100, gaps: [] }) })
    const run = (cmd, args) => {
      if (cmd !== 'npm' && args[1] === 'security-coverage') {
        const o = args.indexOf('--output')
        if (o >= 0) writeFileSync(args[o + 1], JSON.stringify(defaultSecReport({ coveragePct: 100, gaps: [] })))
        const s = args.indexOf('--sarif-output')
        if (s >= 0) {
          if (mode === 'malformed-json') writeFileSync(args[s + 1], '{broken sarif')
          else if (mode === 'missing-runs') writeFileSync(args[s + 1], JSON.stringify({ version: '2.1.0' }))
        }
        return { code: 0, stdout: '', stderr: '' }
      }
      return f.deps.run(cmd, args)
    }
    const state = await main({
      TP_OPENAPI: 'openapi.yaml',
      TP_UPLOAD_SARIF: 'true'
    }, { ...f.deps, run })

    assert.equal(state.exitCode, 0, mode)
    assert.ok(state.outputs['sarif-file'], mode)
    const mainSarif = JSON.parse(readFileSync(state.outputs['sarif-file'], 'utf-8'))
    assert.equal(mainSarif.runs.length, 1, `${mode}: primary SARIF must stay intact`)
    if (mode === 'missing-file') {
      assert.ok(!f.lines.some(l => l.includes('could not merge security-coverage SARIF')), mode)
    } else {
      assert.ok(f.lines.some(l => l === '::warning::could not merge security-coverage SARIF into the main SARIF report'), mode)
    }
  }
})

test('non-2xx HTTP error when posting or updating PR comment warns cleanly without failing passing run', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-pr-err-'))
  try {
    const event = path.join(dir, 'event.json')
    writeFileSync(event, JSON.stringify({ pull_request: { number: 88 } }))
    const env = {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: event,
      GITHUB_TOKEN: 'tok',
      GITHUB_REPOSITORY: 'org/repo'
    }

    // POST failure (500)
    const fPost = fakes({ score: 95, criticals: 0 })
    const postState = await main(env, {
      ...fPost.deps,
      fetch: async (_url, opts = {}) => {
        if (!opts.method) return { ok: true, status: 200, json: async () => [] }
        assert.equal(opts.method, 'POST')
        return { ok: false, status: 500, json: async () => ({ message: 'internal error' }) }
      }
    })
    assert.equal(postState.exitCode, 0)
    assert.ok(fPost.lines.some(l => l === '::warning::could not write the PR comment (500)'))

    // PATCH failure (502)
    const fPatch = fakes({ score: 95, criticals: 0 })
    const patchState = await main(env, {
      ...fPatch.deps,
      fetch: async (_url, opts = {}) => {
        if (!opts.method) {
          return {
            ok: true,
            status: 200,
            json: async () => [{ id: 55, user: { type: 'Bot' }, body: '<!-- testpulse-report -->\nold' }]
          }
        }
        assert.equal(opts.method, 'PATCH')
        return { ok: false, status: 502, json: async () => ({ message: 'bad gateway' }) }
      }
    })
    assert.equal(patchState.exitCode, 0)
    assert.ok(fPatch.lines.some(l => l === '::warning::could not write the PR comment (502)'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('failOnSecurityGap: "warning" fails on warning-severity security gaps while "critical" passes them', async () => {
  const warnOnlyReport = defaultSecReport({
    coveragePct: 90,
    gaps: [{ check: 'missing-forbidden-test', severity: 'warning', verb: 'POST', path: '/orders', detail: 'no 403' }]
  })

  const fWarn = fakes({ score: 95, criticals: 0, secReport: warnOnlyReport })
  const warnState = await main({
    TP_OPENAPI: 'openapi.yaml',
    TP_FAIL_ON_SECURITY_GAP: 'warning'
  }, fWarn.deps)
  assert.equal(warnState.exitCode, 1)
  assert.ok(fWarn.lines.some(l => l === '::error::security coverage gap(s) found (fail-on-security-gap: warning)'))

  const fCrit = fakes({ score: 95, criticals: 0, secReport: warnOnlyReport })
  const critState = await main({
    TP_OPENAPI: 'openapi.yaml',
    TP_FAIL_ON_SECURITY_GAP: 'critical'
  }, fCrit.deps)
  assert.equal(critState.exitCode, 0)
})

test('Red-Team #13: secReport.parseErrors surfaces in Markdown and fails closed when security gates are active', async () => {
  const parseErrReport = {
    coveragePct: 100,
    satisfiedChecks: 2,
    applicableChecks: 2,
    rows: [],
    gaps: [],
    parseErrors: [{ file: 'broken.spec.ts', error: 'SyntaxError' }]
  }

  // With min-security-coverage gate -> fails closed (exitCode 1)
  const fMin = fakes({ score: 95, criticals: 0, secReport: parseErrReport })
  const minState = await main({
    TP_OPENAPI: 'openapi.yaml',
    TP_MIN_SECURITY_COVERAGE: '60',
    GITHUB_STEP_SUMMARY: '/sum'
  }, fMin.deps)
  assert.equal(minState.exitCode, 1)
  assert.ok(fMin.lines.some(l => l.startsWith('::error::') && /failed to parse/i.test(l)), fMin.lines.join('\n'))
  assert.match(fMin.files.get('/sum') ?? '', /⚠️.*1.*failed to parse/i)

  // With fail-on-security-gap gate -> fails closed (exitCode 1)
  const fGap = fakes({ score: 95, criticals: 0, secReport: parseErrReport })
  const gapState = await main({
    TP_OPENAPI: 'openapi.yaml',
    TP_FAIL_ON_SECURITY_GAP: 'critical'
  }, fGap.deps)
  assert.equal(gapState.exitCode, 1)
  assert.ok(fGap.lines.some(l => l.startsWith('::error::') && /failed to parse/i.test(l)), fGap.lines.join('\n'))

  // Without security gates -> warns (exitCode 0) and still surfaces in Markdown
  const fWarn = fakes({ score: 95, criticals: 0, secReport: parseErrReport })
  const warnState = await main({
    TP_OPENAPI: 'openapi.yaml',
    GITHUB_STEP_SUMMARY: '/sum'
  }, fWarn.deps)
  assert.equal(warnState.exitCode, 0)
  assert.ok(fWarn.lines.some(l => l.startsWith('::warning::') && /failed to parse/i.test(l)), fWarn.lines.join('\n'))
  assert.match(fWarn.files.get('/sum') ?? '', /⚠️.*1.*failed to parse/i)
})

test('v0.6.2 supply-chain hardening: npm install pins registry/userconfig, upsertComment blocks redirects, and rules is a reserved subcommand', async () => {
  assert.throws(() => parseInputs({ TP_PATH: 'rules' }), /collides with a CLI subcommand/)
  assert.equal(parseInputs({ TP_PATH: './rules' }).path, './rules')

  const dir = mkdtempSync(path.join(os.tmpdir(), 'tp-v062-act-'))
  try {
    const event = path.join(dir, 'event.json')
    writeFileSync(event, JSON.stringify({ pull_request: { number: 71 } }))
    const fetchOpts = []
    const f = fakes({ score: 95, criticals: 0 })
    await main({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: event,
      GITHUB_TOKEN: 'tok',
      GITHUB_REPOSITORY: 'org/repo'
    }, {
      ...f.deps,
      fetch: async (_url, opts = {}) => {
        fetchOpts.push({ method: opts.method ?? 'GET', redirect: opts.redirect })
        if (!opts.method) return { ok: true, status: 200, json: async () => [] }
        return { ok: true, status: 201, json: async () => ({}) }
      }
    })

    const npmCall = f.calls.find(c => c.cmd === 'npm')
    assert.ok(npmCall, 'expected npm install invocation')
    assert.ok(npmCall.args.includes('--registry=https://registry.npmjs.org'), npmCall.args.join(' '))
    assert.ok(npmCall.args.includes(`--userconfig=${os.devNull}`), npmCall.args.join(' '))
    assert.deepEqual(fetchOpts, [
      { method: 'GET', redirect: 'error' },
      { method: 'POST', redirect: 'error' }
    ])

    // PATCH path also sets redirect: 'error'
    const patchOpts = []
    const fPatch = fakes({ score: 95, criticals: 0 })
    await main({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: event,
      GITHUB_TOKEN: 'tok',
      GITHUB_REPOSITORY: 'org/repo'
    }, {
      ...fPatch.deps,
      fetch: async (_url, opts = {}) => {
        patchOpts.push({ method: opts.method ?? 'GET', redirect: opts.redirect })
        if (!opts.method) {
          return {
            ok: true,
            status: 200,
            json: async () => [{ id: 123, user: { type: 'Bot' }, body: '<!-- testpulse-report -->\nold' }]
          }
        }
        return { ok: true, status: 200, json: async () => ({}) }
      }
    })
    assert.deepEqual(patchOpts, [
      { method: 'GET', redirect: 'error' },
      { method: 'PATCH', redirect: 'error' }
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.6.2 integration smoke: real CLI via TP_LOCAL_CLI analyses tests + OpenAPI and merges SARIF', async () => {
  const localCli = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js')
  assert.ok(existsSync(localCli), `compiled CLI missing at ${localCli}`)

  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tp-act-smoke-'))
  let preservedSarifDir = null
  try {
    const testsDir = path.join(workDir, 'tests')
    mkdirSync(testsDir, { recursive: true })
    writeFileSync(
      path.join(testsDir, 'orders.spec.ts'),
      [
        "import { test, expect } from '@playwright/test'",
        "test('creates order with auth', async ({ request }) => {",
        "  const res = await request.post('/orders', { headers: { authorization: 'Bearer ' + process.env.TOKEN }, data: { amount: 10 } })",
        '  expect(res.status()).toBe(201)',
        '})'
      ].join('\n')
    )
    const openapiPath = path.join(workDir, 'openapi.yaml')
    writeFileSync(
      openapiPath,
      [
        'openapi: 3.0.3',
        'info:',
        '  title: Orders API',
        '  version: 1.0.0',
        'components:',
        '  securitySchemes:',
        '    bearerAuth:',
        '      type: http',
        '      scheme: bearer',
        'paths:',
        '  /orders:',
        '    post:',
        '      security:',
        '        - bearerAuth: []',
        '      responses:',
        "        '201':",
        '          description: Created',
        "        '401':",
        '          description: Unauthorized'
      ].join('\n')
    )

    const lines = []
    const files = new Map()
    const state = await main(
      {
        PATH: process.env.PATH ?? '',
        TP_LOCAL_CLI: localCli,
        TP_PATH: testsDir,
        TP_OPENAPI: openapiPath,
        TP_UPLOAD_SARIF: 'true',
        TP_FAIL_ON_CRITICAL: 'true',
        TP_FAIL_ON_SECURITY_GAP: 'critical',
        GITHUB_OUTPUT: '/out',
        GITHUB_STEP_SUMMARY: '/sum'
      },
      {
        out: l => lines.push(l),
        write: (f, t) => files.set(f, (files.get(f) ?? '') + t)
      }
    )

    preservedSarifDir = state.outputs['sarif-file'] ? path.dirname(state.outputs['sarif-file']) : null
    assert.equal(state.exitCode, 1, 'missing 401 test on secured POST /orders should trip critical security gap gate')
    assert.equal(state.outputs.critical, '0')
    assert.ok(Number(state.outputs.score) >= 0 && Number(state.outputs.score) <= 100)
    assert.equal(state.outputs['security-coverage'], '0')
    assert.ok(Number(state.outputs['security-gaps']) >= 1)
    assert.ok(state.outputs['sarif-file'] && existsSync(state.outputs['sarif-file']))

    const sarif = JSON.parse(readFileSync(state.outputs['sarif-file'], 'utf-8'))
    assert.equal(sarif.version, '2.1.0')
    assert.equal(sarif.runs.length, 2)
    assert.match(files.get('/sum') ?? '', /Security coverage: 0%/)
    assert.match(files.get('/sum') ?? '', /POST \/orders/)
    assert.match(files.get('/out') ?? '', /security-coverage=0\n/)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
    if (preservedSarifDir) rmSync(preservedSarifDir, { recursive: true, force: true })
  }
})

test('100% parseError report fails closed under default inputs while partial parse errors and empty suites do not', async () => {
  const mkCustomRunner = (customReport) => (cmd, args) => {
    if (cmd === 'npm') return { code: 0, stdout: '', stderr: '' }
    const j = args.indexOf('--json-output')
    if (j >= 0) writeFileSync(args[j + 1], JSON.stringify(customReport))
    return { code: 0, stdout: `Quality score: ${customReport.score}/100\n`, stderr: '' }
  }

  // 1. All files failed to parse -> fails closed even with default min-score: 0 and 0 criticals
  for (const envExtra of [{}, { TP_FAIL_ON_CRITICAL: 'false', TP_MIN_SCORE: '0' }]) {
    const f = fakes()
    const allBroken = {
      score: 0,
      files: [
        { file: 'a.spec.ts', parseError: 'Unexpected token', issues: [] },
        { file: 'b.spec.ts', parseError: 'Syntax error', issues: [] }
      ]
    }
    const state = await main(
      { GITHUB_OUTPUT: '/out', GITHUB_STEP_SUMMARY: '/sum', ...envExtra },
      { ...f.deps, run: mkCustomRunner(allBroken) }
    )
    assert.equal(state.exitCode, 1)
    assert.ok(
      f.lines.includes('::error::All 2 analysed test file(s) failed to parse'),
      `expected fail-closed parseError message, got:\n${f.lines.join('\n')}`
    )
    assert.match(f.files.get('/out') ?? '', /score=0\ncritical=0\n/)
    assert.match(f.files.get('/sum') ?? '', /quality score 0\/100/)
  }

  // 2. Partial parse error (1 of 2 files) -> does not trip the 100%-parse-failure gate
  {
    const f = fakes()
    const partial = {
      score: 100,
      files: [
        { file: 'a.spec.ts', parseError: 'Unexpected token', issues: [] },
        { file: 'b.spec.ts', issues: [] }
      ]
    }
    const state = await main({}, { ...f.deps, run: mkCustomRunner(partial) })
    assert.equal(state.exitCode, 0)
    assert.equal(f.lines.some(l => l.includes('failed to parse')), false)
  }

  // 3. Empty files list -> does not trip the 100%-parse-failure gate
  {
    const f = fakes()
    const empty = { score: 100, files: [] }
    const state = await main({}, { ...f.deps, run: mkCustomRunner(empty) })
    assert.equal(state.exitCode, 0)
    assert.equal(f.lines.some(l => l.includes('failed to parse')), false)
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'child_process'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { PassThrough } from 'stream'
import { analyseTools } from '../../src/mcp/audit.js'
import { handleRpcMessage, MCP_TOOLS, resolveWithinWorkspace, startMcpStdioServer } from '../../src/mcp/server.js'
import { RULE_REGISTRY } from '../../src/rule-registry.js'
import { cliRoot, corpus } from './helpers.js'

const bin = path.join(cliRoot, 'dist', 'index.js')

function sendMcpSession(args: string[], messages: unknown[], cwd: string): Promise<{ responses: any[]; rawLines: string[]; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, 'mcp', ...args], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('MCP E2E test timed out'))
    }, 20_000)

    child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf-8') })
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf-8') })
    child.on('error', err => { clearTimeout(timer); reject(err) })
    child.on('close', code => {
      clearTimeout(timer)
      const rawLines = stdout.split('\n').map(l => l.trim()).filter(Boolean)
      const responses = rawLines.map(l => JSON.parse(l))
      resolve({ responses, rawLines, stderr, exitCode: code })
    })

    for (const m of messages) {
      child.stdin.write(JSON.stringify(m) + '\n')
    }
    child.stdin.end()
  })
}

test('MCP server tools pass Testpulse own audit-mcp checks with zero findings', () => {
  const findings = analyseTools(MCP_TOOLS as unknown as Parameters<typeof analyseTools>[0])
  assert.deepEqual(findings, [], `Unexpected audit-mcp findings on own MCP server: ${JSON.stringify(findings)}`)
  for (const t of MCP_TOOLS) {
    assert.equal(t.annotations.readOnlyHint, true)
    assert.equal(t.annotations.destructiveHint, false)
    assert.equal(t.annotations.idempotentHint, true)
    assert.equal(t.annotations.openWorldHint, false)
  }
})

test('MCP resolveWithinWorkspace blocks traversal, outside absolute paths, null bytes, and escaping symlinks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-mcp-root-'))
  try {
    const ws = path.join(dir, 'workspace')
    const outside = path.join(dir, 'outside.spec.ts')
    await mkdir(ws, { recursive: true })
    await writeFile(outside, 'export const secret = 1\n')
    await writeFile(path.join(ws, 'ok.spec.ts'), 'export const ok = 1\n')
    await symlink(outside, path.join(ws, 'escape-link.spec.ts'))

    const resolved = await resolveWithinWorkspace(ws, 'ok.spec.ts')
    assert.ok(resolved.endsWith('ok.spec.ts'))

    await assert.rejects(() => resolveWithinWorkspace(ws, '../outside.spec.ts'), /escapes workspace root/)
    await assert.rejects(() => resolveWithinWorkspace(ws, outside), /escapes workspace root/)
    await assert.rejects(() => resolveWithinWorkspace(ws, 'escape-link.spec.ts'), /symlink outside workspace root/)
    await assert.rejects(() => resolveWithinWorkspace(ws, 'ok.spec.ts\0.txt'), /null bytes/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP stdio E2E: initialize, tools/list, tools/call (analyze, security_coverage, list_rules), redaction, and path traversal rejection', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-mcp-e2e-'))
  try {
    const ws = path.join(dir, 'proj')
    await mkdir(path.join(ws, 'e2e'), { recursive: true })
    await writeFile(path.join(dir, 'secret-outside.spec.ts'), "import { test } from '@playwright/test'\ntest('outside', async () => {})\n")
    await writeFile(
      path.join(ws, 'e2e', 'bad.spec.ts'),
      "import { test } from '@playwright/test'\nconst awsKey = 'AKIAIOSFODNN7EXAMPLQ'\ntest('does nothing useful', async () => { console.log(awsKey) })\n"
    )

    const { responses, exitCode } = await sendMcpSession([], [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'testpulse_list_rules', arguments: { framework: 'playwright', category: 'ai-slop' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'testpulse_analyze', arguments: { path: 'e2e' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'testpulse_analyze', arguments: { path: '../secret-outside.spec.ts' } } },
      { jsonrpc: '2.0', id: 6, method: 'ping' }
    ], ws)

    assert.equal(exitCode, 0)
    assert.equal(responses.length, 6, 'notifications produce no response and stdout contains only JSON-RPC frames')

    // 1. initialize
    const init = responses.find(r => r.id === 1)
    assert.equal(init.result.protocolVersion, '2025-03-26')
    assert.equal(init.result.serverInfo.name, 'testpulse')

    // 2. tools/list
    const list = responses.find(r => r.id === 2)
    assert.deepEqual(
      list.result.tools.map((t: any) => t.name),
      ['testpulse_analyze', 'testpulse_security_coverage', 'testpulse_list_rules']
    )

    // 3. testpulse_list_rules
    const rulesResp = responses.find(r => r.id === 3)
    assert.equal(rulesResp.result.isError, undefined)
    assert.match(rulesResp.result.content[0].text, /no-assertion/)

    // 4. testpulse_analyze (with secret redaction)
    const analyzeResp = responses.find(r => r.id === 4)
    const analyzeText: string = analyzeResp.result.content[0].text
    assert.match(analyzeText, /no-assertion/)
    assert.match(analyzeText, /hardcoded-secret/)
    assert.ok(!analyzeText.includes('AKIAIOSFODNN7EXAMPLQ'), 'secrets must be redacted from MCP output')

    // 5. path traversal rejected cleanly
    const traversalResp = responses.find(r => r.id === 5)
    assert.equal(traversalResp.result.isError, true)
    assert.match(traversalResp.result.content[0].text, /escapes workspace root/)

    // 6. ping
    const pingResp = responses.find(r => r.id === 6)
    assert.deepEqual(pingResp.result, {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP handleRpcMessage: testpulse_security_coverage returns sorted gaps', async () => {
  const bookingsDir = path.join(corpus, 'ai-generated', 'bookings')
  const res = await handleRpcMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'testpulse_security_coverage',
      arguments: { testsPath: 'tests', openapiPath: 'openapi.yaml' }
    }
  }, { workspaceRoot: bookingsDir, toolTimeoutMs: 20_000 })

  assert.ok(res && !res.error)
  const payload = (res.result as any).content[0].text as string
  assert.match(payload, /Security coverage: 45%/)
  assert.match(payload, /missing-object-level-authz-test/)
})

test('MCP resolveWithinWorkspace allows ..foo.spec.ts inside workspace while blocking .. and ../outside', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-mcp-dots-'))
  try {
    const ws = path.join(dir, 'ws')
    await mkdir(ws, { recursive: true })
    await writeFile(path.join(ws, '..foo.spec.ts'), 'export const ok = 1\n')
    await writeFile(path.join(dir, 'outside.spec.ts'), 'export const no = 1\n')

    const resolved = await resolveWithinWorkspace(ws, '..foo.spec.ts')
    assert.ok(resolved.endsWith('..foo.spec.ts'))
    await assert.rejects(() => resolveWithinWorkspace(ws, '..'), /escapes workspace root/)
    await assert.rejects(() => resolveWithinWorkspace(ws, '../outside.spec.ts'), /escapes workspace root/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP testpulse_analyze rejects empty or non-string files array instead of scanning "."', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-mcp-files-'))
  try {
    await writeFile(path.join(dir, 'bad.spec.ts'), "import { test } from '@playwright/test'\ntest('x', async () => {})\n")
    for (const badFiles of [[], ['   '], [123], 'bad.spec.ts', null]) {
      const res = await handleRpcMessage({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'testpulse_analyze', arguments: { files: badFiles } }
      }, { workspaceRoot: dir, toolTimeoutMs: 10_000 })
      assert.ok(res && !res.error)
      assert.equal((res.result as any).isError, true, `expected error for files=${JSON.stringify(badFiles)}`)
      assert.match((res.result as any).content[0].text, /files/i)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP testpulse_analyze auto-applies .testpulse/baseline.json and respects skipBaseline: true', async () => {
  const analyzeSchema = MCP_TOOLS[0].inputSchema.properties as Record<string, unknown>
  assert.ok('skipBaseline' in analyzeSchema, 'skipBaseline must be declared in testpulse_analyze schema')

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-mcp-baseline-'))
  try {
    await mkdir(path.join(dir, 'e2e'), { recursive: true })
    await mkdir(path.join(dir, '.testpulse'), { recursive: true })
    await writeFile(
      path.join(dir, 'e2e', 'bad.spec.ts'),
      "import { test } from '@playwright/test'\ntest('empty test', async ({ page }) => { await page.goto('/') })\n"
    )

    const initial = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: { name: 'testpulse_analyze', arguments: { path: '.' } }
    }, { workspaceRoot: dir, toolTimeoutMs: 10_000 })
    const initialJson = JSON.parse(/```json\r?\n([\s\S]+?)\r?\n```/.exec((initial!.result as any).content[0].text)![1])
    assert.ok(initialJson.counts.total >= 1)
    const fp = initialJson.findings[0].fingerprint
    assert.ok(fp)

    await writeFile(
      path.join(dir, '.testpulse', 'baseline.json'),
      JSON.stringify({ version: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', count: 1, entries: [{ fingerprint: fp }] })
    )

    const baselined = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'testpulse_analyze', arguments: { path: '.' } }
    }, { workspaceRoot: dir, toolTimeoutMs: 10_000 })
    const baselinedJson = JSON.parse(/```json\r?\n([\s\S]+?)\r?\n```/.exec((baselined!.result as any).content[0].text)![1])
    assert.equal(baselinedJson.counts.total, initialJson.counts.total - 1)
    assert.equal(baselinedJson.baseline.existing, 1)

    const skipped = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: { name: 'testpulse_analyze', arguments: { path: '.', skipBaseline: true } }
    }, { workspaceRoot: dir, toolTimeoutMs: 10_000 })
    const skippedJson = JSON.parse(/```json\r?\n([\s\S]+?)\r?\n```/.exec((skipped!.result as any).content[0].text)![1])
    assert.equal(skippedJson.counts.total, initialJson.counts.total)
    assert.equal(skippedJson.baseline, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP testpulse_security_coverage openapiBase works inside workspace git repo and rejects enclosing parent repo', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-mcp-git-'))
  try {
    const sub = path.join(dir, 'sub')
    await mkdir(path.join(sub, 'tests'), { recursive: true })
    await writeFile(path.join(sub, 'tests', 'api.spec.ts'), "import { test, expect } from '@playwright/test'\ntest('ok', async ({ request }) => { const r = await request.get('/items'); expect(r.status()).toBe(200) })\n")
    const baseSpec = `openapi: 3.0.3\ninfo: { title: T, version: '1' }\npaths:\n  /items:\n    get:\n      responses: { '200': { description: OK } }\n`
    const nextSpec = `${baseSpec}  /orders:\n    get:\n      responses: { '200': { description: OK } }\n`
    await writeFile(path.join(sub, 'openapi.yaml'), baseSpec)

    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' })
    await writeFile(path.join(sub, 'openapi.yaml'), nextSpec)

    // Allowed when workspaceRoot contains the git repo
    const ok = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: { name: 'testpulse_security_coverage', arguments: { testsPath: 'sub/tests', openapiPath: 'sub/openapi.yaml', openapiBase: 'HEAD' } }
    }, { workspaceRoot: dir, toolTimeoutMs: 15_000 })
    assert.ok(ok && !ok.error)
    assert.equal((ok.result as any).isError, undefined, (ok.result as any).content[0].text)
    const okJson = JSON.parse(/```json\r?\n([\s\S]+?)\r?\n```/.exec((ok.result as any).content[0].text)![1])
    assert.equal(okJson.changedOperations, 1)
    assert.equal(okJson.totalOperations, 2)

    // Rejected when enclosing git top-level escapes workspaceRoot
    const escaped = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'testpulse_security_coverage', arguments: { testsPath: 'tests', openapiPath: 'openapi.yaml', openapiBase: 'HEAD' } }
    }, { workspaceRoot: sub, toolTimeoutMs: 15_000 })
    assert.ok(escaped && !escaped.error)
    assert.equal((escaped.result as any).isError, true)
    assert.match((escaped.result as any).content[0].text, /escapes workspace root/i)

    // Non-existent openapiBase ref fails closed with isError: true
    const badRef = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'testpulse_security_coverage', arguments: { testsPath: 'sub/tests', openapiPath: 'sub/openapi.yaml', openapiBase: 'nonexistent-ref-xyz' } }
    }, { workspaceRoot: dir, toolTimeoutMs: 15_000 })
    assert.ok(badRef && !badRef.error)
    assert.equal((badRef.result as any).isError, true)
    assert.match((badRef.result as any).content[0].text, /nonexistent-ref-xyz|not found/i)

    // Diverged branch uses git merge-base so changes on main after branching are not reported as changed
    execFileSync('git', ['checkout', '-b', 'main-base'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['checkout', '-b', 'feature'], { cwd: dir, stdio: 'ignore' })
    await writeFile(path.join(sub, 'openapi.yaml'), nextSpec)
    execFileSync('git', ['add', 'sub/openapi.yaml'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'add orders on feature'], { cwd: dir, stdio: 'ignore' })

    execFileSync('git', ['checkout', 'main-base'], { cwd: dir, stdio: 'ignore' })
    await writeFile(
      path.join(sub, 'openapi.yaml'),
      `openapi: 3.0.3\ninfo: { title: T, version: '1' }\nsecurity: [{ bearerAuth: [] }]\npaths:\n  /items:\n    get:\n      responses: { '200': { description: OK } }\n`
    )
    execFileSync('git', ['add', 'sub/openapi.yaml'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'secure items on main'], { cwd: dir, stdio: 'ignore' })

    execFileSync('git', ['checkout', 'feature'], { cwd: dir, stdio: 'ignore' })
    const diverged = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 43,
      method: 'tools/call',
      params: { name: 'testpulse_security_coverage', arguments: { testsPath: 'sub/tests', openapiPath: 'sub/openapi.yaml', openapiBase: 'main-base' } }
    }, { workspaceRoot: dir, toolTimeoutMs: 15_000 })
    assert.ok(diverged && !diverged.error)
    assert.equal((diverged.result as any).isError, undefined, (diverged.result as any).content[0].text)
    const divergedJson = JSON.parse(/```json\r?\n([\s\S]+?)\r?\n```/.exec((diverged.result as any).content[0].text)![1])
    assert.deepEqual(divergedJson.rows.map((r: { path: string }) => r.path), ['/orders'], 'must diff against merge-base, not main tip')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP startMcpStdioServer: enforces MAX_LINE_BYTES with newline/multi-chunk discard, backpressure, and console guards', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const errOut = new PassThrough()

  let outText = ''
  let errText = ''
  output.on('data', (c: Buffer) => { outText += c.toString('utf-8') })
  errOut.on('data', (c: Buffer) => { errText += c.toString('utf-8') })

  let pauseCalls = 0
  let resumeCalls = 0
  const origPause = input.pause.bind(input)
  const origResume = input.resume.bind(input)
  input.pause = () => { pauseCalls++; return origPause() }
  input.resume = () => { resumeCalls++; return origResume() }

  const origLog = console.log
  const origInfo = console.info
  const origDebug = console.debug

  const serverDone = startMcpStdioServer({ workspaceRoot: cliRoot, stdin: input, stdout: output, stderr: errOut })

  // Console guard check while running
  console.log('guard-log')
  console.info('guard-info')
  console.debug('guard-debug')

  // Case 1: oversized line WITH '\n' in the same chunk followed by valid ping
  const big = 'x'.repeat(2 * 1024 * 1024 + 50)
  input.write(big + '\n{"jsonrpc":"2.0","id":101,"method":"ping"}\n')

  // Case 2: oversized line split across chunks (discardUntilNewline) followed by valid ping
  input.write('y'.repeat(1500 * 1024))
  input.write('z'.repeat(1500 * 1024))
  input.write('tail\n{"jsonrpc":"2.0","id":102,"method":"ping"}\n')

  // Case 3: 40 pipelined pings trigger pause/resume backpressure and all respond
  for (let i = 0; i < 40; i++) {
    input.write(`{"jsonrpc":"2.0","id":${200 + i},"method":"ping"}\n`)
  }
  input.end()

  await serverDone

  assert.equal(console.log, origLog, 'console.log must be restored')
  assert.equal(console.info, origInfo, 'console.info must be restored')
  assert.equal(console.debug, origDebug, 'console.debug must be restored')
  assert.match(errText, /guard-log/)
  assert.match(errText, /guard-info/)
  assert.match(errText, /guard-debug/)

  const frames = outText.split('\n').filter(Boolean).map(l => JSON.parse(l))
  const oversizeErrors = frames.filter(f => f.error?.code === -32600)
  assert.equal(oversizeErrors.length, 2, `expected 2 oversize errors, got ${oversizeErrors.length}`)
  assert.ok(frames.some(f => f.id === 101 && !f.error))
  assert.ok(frames.some(f => f.id === 102 && !f.error))
  for (let i = 0; i < 40; i++) {
    assert.ok(frames.some(f => f.id === 200 + i && !f.error), `missing response for id ${200 + i}`)
  }
  assert.ok(pauseCalls >= 1, `expected input.pause() backpressure call, got ${pauseCalls}`)
  assert.ok(resumeCalls >= 1, `expected input.resume() call, got ${resumeCalls}`)
})

test('MCP testpulse_list_rules framework enum stays aligned with RULE_REGISTRY', () => {
  const listRulesTool = MCP_TOOLS.find(t => t.name === 'testpulse_list_rules')!
  const schemaEnum = [...listRulesTool.inputSchema.properties.framework.enum].sort()
  const registryFrameworks = [...new Set(Object.values(RULE_REGISTRY).flatMap(r => r.frameworks))].sort()
  assert.deepEqual(schemaEnum, registryFrameworks)
})

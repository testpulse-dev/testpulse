import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'child_process'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { analyseTools } from '../../src/mcp/audit.js'
import { handleRpcMessage, MCP_TOOLS, resolveWithinWorkspace } from '../../src/mcp/server.js'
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

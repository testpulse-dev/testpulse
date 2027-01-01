import { readFileSync } from 'fs'
import { realpath, stat } from 'fs/promises'
import path from 'path'
import type { Readable, Writable } from 'stream'
import { analyzeDirectory } from '../analyzer.js'
import { readOpenApiAtRef } from '../commands/shared.js'
import { diffOpenApiTargets, parseOpenApiFile } from '../openapi.js'
import { RULE_REGISTRY } from '../rule-registry.js'
import { computeScore } from '../scoring.js'
import { computeSecurityCoverage } from '../security/coverage.js'
import { collectFailedRelFiles, createDirectoryScopeMatcher, partitionWithBaseline, readBaselineFile } from '../utils/baseline.js'
import { redactSecrets } from '../utils/redact.js'
import { isInsideBoundary } from '../utils/walk.js'

const PROTOCOL_VERSION = '2025-03-26'
const MAX_LINE_BYTES = 2 * 1024 * 1024
const MAX_PENDING_REQUESTS = 32
const MAX_OUTPUT_CHARS = 512 * 1024
const DEFAULT_TOOL_TIMEOUT_MS = 30_000

const SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const

export const MCP_TOOLS = [
  {
    name: 'testpulse_analyze',
    description: 'Run static test-quality and security-hygiene analysis on a test directory or specific test files inside the workspace. Returns quality score, grade, counts, and findings with actionable suggestions.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          maxLength: 500,
          description: 'Workspace-relative path to a test directory or single test file (default: ".")'
        },
        files: {
          type: 'array',
          items: { type: 'string', maxLength: 500 },
          maxItems: 100,
          description: 'Optional list of workspace-relative test file paths to analyse instead of walking a directory'
        },
        skipIgnores: {
          type: 'boolean',
          description: 'Ignore .testpulse/ignores.json when true (default: false)'
        },
        skipInlineIgnores: {
          type: 'boolean',
          description: 'Ignore inline testpulse-disable-next-line comments when true (default: false)'
        },
        skipBaseline: {
          type: 'boolean',
          description: 'Ignore .testpulse/baseline.json when true (default: false)'
        },
        maxFindings: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum number of findings to include in the response (default: 100)'
        }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'testpulse_security_coverage',
    description: 'Compute the OpenAPI x API-tests security coverage matrix (401 unauthenticated, 403 forbidden, BOLA/IDOR cross-user access, and 400/422 input validation) and return gaps sorted by risk.',
    inputSchema: {
      type: 'object',
      properties: {
        testsPath: {
          type: 'string',
          maxLength: 500,
          description: 'Workspace-relative path to the test directory (Playwright, Karate, Cypress, Vitest/Jest API, or REST Assured)'
        },
        openapiPath: {
          type: 'string',
          maxLength: 500,
          description: 'Workspace-relative path to the OpenAPI specification (.yaml, .yml, or .json)'
        },
        openapiBase: {
          type: 'string',
          maxLength: 200,
          pattern: '^[A-Za-z0-9_./~^@-]+$',
          description: 'Optional git ref (e.g. origin/main) to report gaps only for added or modified OpenAPI operations'
        }
      },
      required: ['testsPath', 'openapiPath'],
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'testpulse_list_rules',
    description: 'List all built-in Testpulse static analysis rules with their IDs, categories, supported frameworks, default severity, enabled-by-default status, and descriptions.',
    inputSchema: {
      type: 'object',
      properties: {
        framework: {
          type: 'string',
          enum: ['playwright', 'karate', 'cucumber', 'selenium', 'cypress', 'vitest', 'jest'],
          description: 'Filter rules to a specific test framework'
        },
        category: {
          type: 'string',
          enum: ['ai-slop', 'security-hygiene', 'ai-app'],
          description: 'Filter rules to a specific category'
        }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  }
] as const

/**
 * Resolve `userPath` strictly inside `workspaceRoot`.
 * Rejects null bytes, `..` traversal, out-of-workspace absolute paths, and symlinks pointing outside `workspaceRoot`.
 */
export async function resolveWithinWorkspace(workspaceRoot: string, userPath: string): Promise<string> {
  if (typeof userPath !== 'string' || userPath.length === 0) {
    throw new Error('Path must be a non-empty string')
  }
  if (userPath.includes('\0')) {
    throw new Error('Path must not contain null bytes')
  }
  if (userPath.length > 500) {
    throw new Error('Path exceeds maximum allowed length (500 characters)')
  }

  const realRoot = await realpath(workspaceRoot)
  const candidate = path.resolve(realRoot, userPath)
  if (!isInsideBoundary(candidate, realRoot)) {
    throw new Error(`Path "${userPath}" escapes workspace root`)
  }

  let realTarget: string
  try {
    realTarget = await realpath(candidate)
  } catch {
    throw new Error(`Path "${userPath}" does not exist`)
  }

  if (!isInsideBoundary(realTarget, realRoot)) {
    throw new Error(`Path "${userPath}" resolves via symlink outside workspace root`)
  }
  return realTarget
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      err => { clearTimeout(timer); reject(err) }
    )
  })
}

function clampAndRedact(text: string): string {
  const redacted = redactSecrets(text)
  if (redacted.length <= MAX_OUTPUT_CHARS) return redacted
  return redacted.slice(0, MAX_OUTPUT_CHARS) + '\n... [output truncated]'
}

function formatToolResult(summary: string, data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  const payload = `${summary}\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``
  return {
    content: [{ type: 'text', text: clampAndRedact(payload) }]
  }
}

export interface McpServerOptions {
  workspaceRoot?: string
  toolTimeoutMs?: number
  stdin?: Readable
  stdout?: Writable
  stderr?: Writable
}

async function handleAnalyze(args: Record<string, unknown>, workspaceRoot: string) {
  const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
  const skipIgnores = args.skipIgnores === true
  const skipInlineIgnores = args.skipInlineIgnores === true
  const skipBaseline = args.skipBaseline === true
  const maxFindings = typeof args.maxFindings === 'number' && Number.isInteger(args.maxFindings)
    ? Math.max(1, Math.min(500, args.maxFindings))
    : 100

  const realRoot = await realpath(workspaceRoot)
  let targetDir: string
  let onlyFiles: string[] | undefined

  if (args.files !== undefined) {
    if (!Array.isArray(args.files) || args.files.length === 0 || !args.files.every(f => typeof f === 'string' && f.trim().length > 0)) {
      throw new Error('files must be a non-empty array of non-empty strings')
    }
    if (args.files.length > 100) throw new Error('files array exceeds limit of 100 items')
    const resolvedFiles: string[] = []
    for (const f of args.files as string[]) {
      const abs = await resolveWithinWorkspace(workspaceRoot, f)
      if (!(await stat(abs)).isFile()) throw new Error(`"${f}" is not a file`)
      resolvedFiles.push(abs)
    }
    targetDir = realRoot
    onlyFiles = resolvedFiles
  } else {
    targetDir = await resolveWithinWorkspace(workspaceRoot, rawPath)
  }

  const outcome = await analyzeDirectory(targetDir, { skipIgnores, skipInlineIgnores, onlyFiles, rootBoundary: realRoot })
  let activeResults = outcome.results
  let baselineSummary: { existing: number; resolved: number; total: number } | undefined

  if (!skipBaseline && outcome.config.baselinePath) {
    const baseline = await readBaselineFile(outcome.config.baselinePath, { rootBoundary: realRoot })
    if (baseline) {
      const baselineRoot = path.dirname(path.dirname(outcome.config.baselinePath))
      const targetIsFile = await stat(targetDir).then(st => st.isFile()).catch(() => false)
      const partialScan = Boolean(onlyFiles && onlyFiles.length > 0) || targetIsFile || !isInsideBoundary(targetDir, baselineRoot)
      const inDirScope = createDirectoryScopeMatcher(targetDir, baselineRoot)
      const failedFiles = collectFailedRelFiles(outcome.results, baselineRoot)
      const part = partitionWithBaseline(outcome.results, baseline, {
        partialScan,
        inScope: entry => inDirScope(entry.file),
        failedFiles
      })
      activeResults = part.newResults
      baselineSummary = {
        existing: part.existingCount,
        resolved: part.resolvedFingerprints.length,
        total: part.baselineTotal
      }
    }
  }

  const allIssues = activeResults.flatMap(r =>
    r.issues.map(issue => ({
      file: path.relative(realRoot, r.file).replace(/\\/g, '/'),
      line: issue.line,
      rule: issue.rule,
      severity: issue.severity,
      category: issue.category,
      message: issue.message,
      ...(issue.suggestion ? { suggestion: issue.suggestion } : {}),
      ...(issue.fingerprint ? { fingerprint: issue.fingerprint } : {})
    }))
  )

  const critical = allIssues.filter(i => i.severity === 'critical').length
  const warning = allIssues.filter(i => i.severity === 'warning').length
  const info = allIssues.filter(i => i.severity === 'info').length
  const parseErrors = activeResults
    .filter((r): r is typeof r & { parseError: string } => Boolean(r.parseError))
    .map(r => ({ file: path.relative(realRoot, r.file).replace(/\\/g, '/'), error: r.parseError }))
  const clean = activeResults.filter(r => r.issues.length === 0 && !r.parseError).length
  const details = computeScore({
    tests: activeResults.reduce((n, r) => n + (r.tests ?? 0), 0),
    files: activeResults.length,
    cleanFiles: clean,
    critical,
    warning,
    info,
    parseErrors: parseErrors.length
  })

  const sevRank = { critical: 0, warning: 1, info: 2 } as const
  const sorted = [...allIssues].sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.file.localeCompare(b.file) || a.line - b.line)
  const truncated = sorted.length > maxFindings
  const findings = sorted.slice(0, maxFindings)

  const summary = `Testpulse analysis: score ${details.score}/100 (grade ${details.grade}), ${activeResults.length} file(s), ${details.tests} test(s), ${critical} critical, ${warning} warning, ${info} info${baselineSummary ? `, ${baselineSummary.existing} baselined` : ''}.`
  return formatToolResult(summary, {
    score: details.score,
    grade: details.grade,
    tests: details.tests,
    filesScanned: activeResults.length,
    cleanFilesPercent: details.cleanFilesPercent,
    findingsPer100Tests: details.findingsPer100Tests,
    counts: { critical, warning, info, total: allIssues.length },
    suppressed: outcome.suppressed,
    inlineSuppressed: outcome.inlineSuppressed,
    ...(baselineSummary ? { baseline: baselineSummary } : {}),
    ...(parseErrors.length > 0 ? { parseErrors } : {}),
    truncated,
    findings
  })
}

async function handleSecurityCoverage(args: Record<string, unknown>, workspaceRoot: string, toolTimeoutMs: number) {
  if (typeof args.testsPath !== 'string' || typeof args.openapiPath !== 'string') {
    throw new Error('testsPath and openapiPath are required strings')
  }
  const realRoot = await realpath(workspaceRoot)
  const testsDir = await resolveWithinWorkspace(workspaceRoot, args.testsPath)
  const specFile = await resolveWithinWorkspace(workspaceRoot, args.openapiPath)

  let targets = await parseOpenApiFile(specFile)
  const totalOperations = targets.length
  let baseRef: string | undefined

  if (typeof args.openapiBase === 'string' && args.openapiBase.trim()) {
    baseRef = args.openapiBase.trim()
    const baseTargets = await readOpenApiAtRef(specFile, baseRef, {
      rootBoundary: realRoot,
      timeoutMs: toolTimeoutMs
    })
    targets = diffOpenApiTargets(targets, baseTargets)
  }

  const outcome = await analyzeDirectory(testsDir, { skipIgnores: true, rootBoundary: realRoot, endpointsOnly: true })
  const parseErrors = outcome.results
    .filter((r): r is typeof r & { parseError: string } => Boolean(r.parseError))
    .map(r => ({ file: path.relative(realRoot, r.file).replace(/\\/g, '/'), error: r.parseError }))
  const report = computeSecurityCoverage(targets, outcome.endpoints)

  const summary = `Security coverage: ${report.coveragePct}% (${report.satisfiedChecks}/${report.applicableChecks} applicable checks, ${report.gaps.length} gap(s)${baseRef ? `, diff vs ${baseRef}: ${targets.length}/${totalOperations} operations` : ''}${parseErrors.length > 0 ? `, ${parseErrors.length} parse error(s)` : ''}).`
  return formatToolResult(summary, {
    coveragePct: report.coveragePct,
    satisfiedChecks: report.satisfiedChecks,
    applicableChecks: report.applicableChecks,
    ...(baseRef ? { baseRef, changedOperations: targets.length, totalOperations } : {}),
    ...(parseErrors.length > 0 ? { parseErrors } : {}),
    gaps: report.gaps.map(g => ({
      check: g.check,
      severity: g.severity,
      verb: g.verb,
      path: g.path,
      detail: g.detail,
      ...(g.line ? { line: g.line } : {})
    })),
    rows: report.rows.map(r => ({
      verb: r.verb,
      path: r.path,
      secured: r.secured,
      covered: r.covered,
      applicable: r.applicable,
      testedAt: r.testedAt.map(t => ({
        file: path.relative(realRoot, t.file).replace(/\\/g, '/'),
        line: t.line,
        scenarioName: t.scenarioName
      }))
    }))
  })
}

function handleListRules(args: Record<string, unknown>) {
  const framework = typeof args.framework === 'string' ? args.framework : undefined
  const category = typeof args.category === 'string' ? args.category : undefined

  const rules = Object.values(RULE_REGISTRY)
    .filter(r => (!framework || r.frameworks.includes(framework as typeof r.frameworks[number])))
    .filter(r => (!category || r.category === category))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(r => ({
      id: r.id,
      category: r.category,
      frameworks: r.frameworks,
      severity: r.severity,
      defaultEnabled: !r.defaultOff,
      description: r.description
    }))

  const summary = `Testpulse rule registry: ${rules.length} rule(s)${framework ? ` for ${framework}` : ''}${category ? ` in ${category}` : ''}.`
  return formatToolResult(summary, { count: rules.length, rules })
}

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export async function handleRpcMessage(
  msg: JsonRpcRequest,
  opts: { workspaceRoot: string; toolTimeoutMs: number }
): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: msg?.id ?? null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
    }
  }

  const isNotification = msg.id === undefined
  const id = msg.id ?? null

  if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
    return null
  }

  if (msg.method === 'initialize') {
    const requestedVersion = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : PROTOCOL_VERSION
    const negotiated = ['2025-03-26', '2024-11-05'].includes(requestedVersion) ? requestedVersion : PROTOCOL_VERSION
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: { name: 'testpulse', version: SERVER_VERSION }
      }
    }
  }

  if (msg.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (msg.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS }
    }
  }

  if (msg.method === 'tools/call') {
    const params = msg.params
    if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: tool name is required' } }
    }
    const toolArgs = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {}) as Record<string, unknown>

    try {
      let result: { content: Array<{ type: 'text'; text: string }> }
      if (params.name === 'testpulse_analyze') {
        result = await withTimeout(handleAnalyze(toolArgs, opts.workspaceRoot), opts.toolTimeoutMs, 'testpulse_analyze')
      } else if (params.name === 'testpulse_security_coverage') {
        result = await withTimeout(handleSecurityCoverage(toolArgs, opts.workspaceRoot, opts.toolTimeoutMs), opts.toolTimeoutMs, 'testpulse_security_coverage')
      } else if (params.name === 'testpulse_list_rules') {
        result = handleListRules(toolArgs)
      } else {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params.name}` } }
      }
      return { jsonrpc: '2.0', id, result }
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err))
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${errMsg}` }],
          isError: true
        }
      }
    }
  }

  if (isNotification) return null
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${msg.method}` }
  }
}

export async function startMcpStdioServer(opts: McpServerOptions = {}): Promise<void> {
  const workspaceRoot = path.resolve(opts.workspaceRoot ?? process.cwd())
  const toolTimeoutMs = opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  const input = opts.stdin ?? process.stdin
  const output = opts.stdout ?? process.stdout
  const errOut = opts.stderr ?? process.stderr

  // Guard stdout against any accidental console.{log,info,debug} calls from internal analyzers or parsers.
  const origLog = console.log
  const origInfo = console.info
  const origDebug = console.debug
  const redirectToErr = (...args: unknown[]) => {
    errOut.write(args.map(String).join(' ') + '\n')
  }
  console.log = redirectToErr
  console.info = redirectToErr
  console.debug = redirectToErr

  const send = (res: JsonRpcResponse) => {
    if (!output.destroyed && output.writable) {
      output.write(JSON.stringify(res) + '\n')
    }
  }

  let buffer = ''
  let bufferBytes = 0
  let discardUntilNewline = false
  let pendingTail = ''
  let pendingTailOffset = 0
  let pendingCount = 0
  let paused = false
  let ended = false
  let finished = false
  let pending = Promise.resolve()

  await new Promise<void>(resolve => {
    const finish = () => {
      if (finished) return
      finished = true
      ended = true
      pending.finally(() => {
        console.log = origLog
        console.info = origInfo
        console.debug = origDebug
        resolve()
      })
    }

    const tryFinish = () => {
      if (!ended || pendingTailOffset < pendingTail.length) return
      if (!discardUntilNewline && buffer.trim()) {
        const trailing = buffer
        buffer = ''
        bufferBytes = 0
        enqueueLine(trailing)
      } else {
        buffer = ''
        bufferBytes = 0
      }
      finish()
    }

    const enqueueLine = (line: string) => {
      if (!line.trim()) return
      pendingCount++
      if (pendingCount >= MAX_PENDING_REQUESTS && !paused) {
        paused = true
        input.pause()
      }
      pending = pending.then(async () => {
        let parsed: JsonRpcRequest | undefined
        try {
          try {
            parsed = JSON.parse(line) as JsonRpcRequest
          } catch {
            send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
            return
          }
          try {
            const res = await handleRpcMessage(parsed, { workspaceRoot, toolTimeoutMs })
            if (res) send(res)
          } catch (err) {
            const message = redactSecrets(err instanceof Error ? err.message : String(err))
            errOut.write(`testpulse mcp error: ${message}\n`)
            if (parsed && typeof parsed === 'object' && parsed.id !== undefined) {
              send({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: 'Internal error' } })
            }
          }
        } finally {
          pendingCount--
          if (pendingTailOffset < pendingTail.length) {
            drainTail()
          } else if (paused && pendingCount < MAX_PENDING_REQUESTS && !ended) {
            paused = false
            input.resume()
          } else if (ended) {
            tryFinish()
          }
        }
      })
    }

    const drainTail = () => {
      while (pendingTailOffset < pendingTail.length) {
        if (pendingCount >= MAX_PENDING_REQUESTS) {
          if (!paused) {
            paused = true
            input.pause()
          }
          break
        }

        const nl = pendingTail.indexOf('\n', pendingTailOffset)
        if (discardUntilNewline) {
          if (nl === -1) {
            pendingTailOffset = pendingTail.length
            break
          }
          discardUntilNewline = false
          pendingTailOffset = nl + 1
          continue
        }

        if (nl === -1) {
          const piece = pendingTail.slice(pendingTailOffset)
          pendingTailOffset = pendingTail.length
          bufferBytes += Buffer.byteLength(piece, 'utf-8')
          if (bufferBytes > MAX_LINE_BYTES) {
            buffer = ''
            bufferBytes = 0
            discardUntilNewline = true
            send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `Request exceeded ${MAX_LINE_BYTES} byte limit` } })
          } else {
            buffer += piece
          }
          break
        }

        const piece = pendingTail.slice(pendingTailOffset, nl)
        pendingTailOffset = nl + 1
        const lineBytes = bufferBytes + Buffer.byteLength(piece, 'utf-8')
        if (lineBytes > MAX_LINE_BYTES) {
          buffer = ''
          bufferBytes = 0
          send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `Request exceeded ${MAX_LINE_BYTES} byte limit` } })
          continue
        }
        const line = buffer + piece
        buffer = ''
        bufferBytes = 0
        enqueueLine(line)
      }

      if (pendingTailOffset >= pendingTail.length) {
        pendingTail = ''
        pendingTailOffset = 0
        if (paused && pendingCount < MAX_PENDING_REQUESTS && !ended) {
          paused = false
          input.resume()
        }
        if (ended) tryFinish()
      } else if (pendingTailOffset > 65_536) {
        pendingTail = pendingTail.slice(pendingTailOffset)
        pendingTailOffset = 0
      }
    }

    input.setEncoding('utf-8')
    input.on('data', (chunk: string) => {
      if (pendingTailOffset >= pendingTail.length) {
        pendingTail = chunk
        pendingTailOffset = 0
      } else {
        if (pendingTailOffset > 0) {
          pendingTail = pendingTail.slice(pendingTailOffset)
          pendingTailOffset = 0
        }
        pendingTail += chunk
      }
      drainTail()
    })
    input.on('end', () => {
      ended = true
      tryFinish()
    })
    input.on('error', () => {
      pendingTail = ''
      pendingTailOffset = 0
      buffer = ''
      bufferBytes = 0
      finish()
    })
  })
}

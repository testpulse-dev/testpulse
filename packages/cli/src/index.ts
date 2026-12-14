#!/usr/bin/env node
import path from 'path'
import { execFileSync } from 'child_process'
import { realpathSync, writeFileSync } from 'fs'
import { readFile } from 'fs/promises'
import { scanAiAppCoverage } from './security/ai-app-coverage.js'
import { analyseTools, listToolsHttp, listToolsStdio } from './mcp/audit.js'
import { judgeFile, type JudgedFile, defaultCacheDir } from './judge/index.js'
import { toSarif, toJson } from './reporter/sarif.js'
import { computeSecurityCoverage, printMatrix } from './security/coverage.js'
import { analyzeDirectory } from './analyzer.js'
import { reporter } from './reporter/index.js'
import { assertSafeUploadUrl, HTTP_TIMEOUT_MS, pushRun } from './pusher.js'
import { parseOpenApiFile } from './openapi.js'
import { loadJunitResults } from './junit.js'
import { findDocFiles, parseDocFile } from './docs.js'
import { scanCodebase, summarizeForPrompt } from './codebase.js'
import { oneLine } from './utils/text.js'

const USAGE = `Usage: testpulse <path> [options]          analyse a directory
       testpulse ingest-openapi <file> [options]  upload an OpenAPI spec as coverage targets
       testpulse ai-coverage <path> [--fail-on critical]  OWASP LLM test coverage (prompt injection, prompt leak, output handling, tool permissions)
       testpulse audit-mcp (--stdio "<cmd args>" | --url <endpoint>) [--tests <dir>] [--fail-on critical]  audit an MCP server's tools
       testpulse judge <path> [--changed-since <ref>] [--max-files N] [--min-score 1-5]  LLM review of test quality (needs ANTHROPIC_API_KEY)
       testpulse judge-eval <labels.json> [dir]  agreement of the judge with human scores
       testpulse security-coverage <path> --openapi <spec> [options]  endpoint x security-test matrix

Analyse options:
  --push <api-url>         POST results to a Testpulse API
  --project <slug>         project slug (required with --push / ingest-openapi)
  --no-exit                don't exit 1 on critical issues
  --no-ignore              ignore .testpulse/ignores.json (show everything)
  --print-fingerprints     show each issue's fingerprint inline
  --junit <glob>           parse JUnit XML result files and push per-scenario pass/fail
  --format <text|sarif|json>  output format (default text; sarif/json need --output or print to stdout)
  --output <file>          write sarif/json to a file instead of stdout
  --changed-since <ref>    only report files changed vs a git ref (e.g. origin/main)

ingest-openapi options:
  --push <api-url>         REQUIRED — where to upload the targets
  --project <slug>         REQUIRED — project to attach the targets to
  --token <token>          project token (or TESTPULSE_TOKEN env var); the API requires one

Config files (project root):
  .testpulse/ignores.json  list of { fingerprint, rule?, reason? } to suppress
  .testpulse/config.json   { rules?: {<name>: "off" | { off?, severity? }},
                             ignoreFiles?: [<glob>, ...] }`

async function runIngestOpenApi(args: string[]): Promise<void> {
  let pushUrl: string | undefined
  let project: string | undefined
  let token: string | undefined
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--push') pushUrl = args[++i]
    else if (a === '--project') project = args[++i]
    else if (a === '--token') token = args[++i]
    else positional.push(a)
  }
  const file = positional[0]
  if (!file || !pushUrl || !project) {
    console.error('Usage: testpulse ingest-openapi <file> --push <api-url> --project <slug>')
    process.exit(2)
  }

  const absolutePath = path.resolve(process.cwd(), file)
  console.log(`\nTestpulse — parsing ${absolutePath}\n`)
  const targets = await parseOpenApiFile(absolutePath)
  console.log(`Found ${targets.length} operations.`)

  const endpoint = pushUrl.replace(/\/$/, '') + `/api/projects/${encodeURIComponent(project)}/coverage-targets`
  const tok = token ?? process.env.TESTPULSE_TOKEN
  assertSafeUploadUrl(endpoint, Boolean(tok))
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(tok ? { authorization: `Bearer ${tok}` } : {})
    },
    body: JSON.stringify({ source: path.basename(file), targets }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  })
  if (!res.ok) {
    const body = await res.text()
    console.error(`Upload failed: ${res.status} ${res.statusText} — ${body}`)
    process.exit(2)
  }
  const data = await res.json() as { inserted: number; total: number }
  console.log(`Uploaded ${data.inserted} new targets (total now: ${data.total}) to ${endpoint}`)
}

/** Directory that report locations are relative to: the git repo root (what GitHub code scanning expects), else the analysed dir. */
function reportRoot(dir: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || dir
  } catch {
    return dir
  }
}

/** The path with symlinks resolved, so the same file compares equal however it was reached. */
function canonical(file: string): string {
  try { return realpathSync.native(file) } catch { return path.resolve(file) }
}

/** A test for "is this analysed file among those changed since `ref`". */
function changedSinceFilter(ref: string, dir: string): (file: string) => boolean {
  if (!/^(?!-)[A-Za-z0-9_./~^@-]+$/.test(ref)) {
    console.error('--changed-since: invalid git ref')
    process.exit(2)
  }
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf-8' }).trim()
    // -z: otherwise git quotes and escapes non-ASCII file names, which then match nothing
    const diff = execFileSync('git', ['diff', '--name-only', '-z', '--diff-filter=ACMR', `${ref}...HEAD`], { cwd: top, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
    const changed = new Set(diff.split('\0').filter(Boolean).map(f => canonical(path.resolve(top, f))))
    return file => changed.has(canonical(file))
  } catch (err) {
    console.error(`--changed-since failed (is "${ref}" fetched? CI needs fetch-depth: 0): ${err instanceof Error ? err.message.split('\n')[0] : err}`)
    process.exit(2)
  }
}

async function runSecurityCoverage(args: string[]): Promise<void> {
  let spec: string | undefined
  let format: 'text' | 'json' = 'text'
  let failOn: 'critical' | 'warning' | undefined
  let minCoverage: number | undefined
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--openapi') spec = args[++i]
    else if (a === '--format') format = args[++i] === 'json' ? 'json' : 'text'
    else if (a === '--fail-on') {
      const v = args[++i]
      if (v !== 'critical' && v !== 'warning') { console.error('--fail-on must be critical or warning'); process.exit(2) }
      failOn = v
    }
    else if (a === '--min-coverage') minCoverage = Number(args[++i])
    else positional.push(a)
  }
  const dir = positional[0]
  if (!dir || !spec) {
    console.error('Usage: testpulse security-coverage <tests-path> --openapi <spec.yaml|json> [--format text|json] [--fail-on critical|warning] [--min-coverage N]')
    process.exit(2)
  }
  if (minCoverage !== undefined && !(minCoverage >= 0 && minCoverage <= 100)) {
    console.error('--min-coverage must be 0-100'); process.exit(2)
  }

  const targets = await parseOpenApiFile(path.resolve(process.cwd(), spec))
  const outcome = await analyzeDirectory(path.resolve(process.cwd(), dir), { skipIgnores: true })
  const report = computeSecurityCoverage(targets, outcome.endpoints)

  if (format === 'json') {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    console.log(`\nTestpulse — security coverage (${targets.length} operations, ${outcome.endpoints.length} test calls)\n`)
    printMatrix(report)
    console.log(`\nSecurity coverage: ${report.coveragePct}% (${report.satisfiedChecks}/${report.applicableChecks} applicable checks)\n`)
    if (report.gaps.length > 0) {
      console.log('Gaps (highest risk first):')
      for (const g of report.gaps) {
        const icon = g.severity === 'critical' ? '✗' : g.severity === 'warning' ? '⚠' : 'ℹ'
        console.log(`  ${icon} [${g.check}] ${oneLine(g.detail)}`)
      }
      console.log()
    }
  }

  const blocking = failOn === 'critical'
    ? report.gaps.some(g => g.severity === 'critical')
    : failOn === 'warning'
      ? report.gaps.some(g => g.severity !== 'info')
      : false
  const belowMin = minCoverage !== undefined && report.coveragePct < minCoverage
  // exitCode, not exit(): exiting at once cuts off output still queued for a pipe
  if (blocking || belowMin) process.exitCode = 1
}

function judgeSetup(label: string): { apiKey: string; model: string; baseUrl?: string } {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) {
    console.error(`${label} needs ANTHROPIC_API_KEY (bring your own key). Test code is sent to the Anthropic API with secrets redacted.`)
    process.exit(2)
  }
  return { apiKey, model: process.env.TESTPULSE_JUDGE_MODEL ?? 'claude-haiku-4-5-20251001', baseUrl: process.env.TESTPULSE_JUDGE_BASE_URL }
}

const JUDGEABLE = /\.(spec|test)\.[tj]sx?$|\.feature$/

async function runJudge(args: string[]): Promise<void> {
  let changedSince: string | undefined
  let maxFiles = 10
  let minScore: number | undefined
  let format: 'text' | 'json' = 'text'
  let useCache = true
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--changed-since') changedSince = args[++i]
    else if (a === '--max-files') maxFiles = Number(args[++i])
    else if (a === '--min-score') minScore = Number(args[++i])
    else if (a === '--format') format = args[++i] === 'json' ? 'json' : 'text'
    else if (a === '--no-cache') useCache = false
    else positional.push(a)
  }
  if (!Number.isInteger(maxFiles) || maxFiles < 1) { console.error('--max-files must be a positive integer'); process.exit(2) }
  if (minScore !== undefined && !(minScore >= 1 && minScore <= 5)) { console.error('--min-score must be 1-5'); process.exit(2) }

  const dir = path.resolve(process.cwd(), positional[0] ?? './e2e')
  const cfg = judgeSetup('judge')
  const log = format === 'json' ? console.error : console.log

  const outcome = await analyzeDirectory(dir, { skipIgnores: false })
  let candidates = outcome.results.filter(r => JUDGEABLE.test(r.file))
  if (changedSince) {
    const isChanged = changedSinceFilter(changedSince, dir)
    candidates = candidates.filter(r => isChanged(r.file))
  }
  const skipped = Math.max(0, candidates.length - maxFiles)
  candidates = candidates.slice(0, maxFiles)

  log(`\nTestpulse judge — ${candidates.length} file(s), model ${cfg.model}${skipped ? ` (${skipped} more skipped by --max-files)` : ''}\n`)

  const cacheDir = useCache ? defaultCacheDir() : undefined
  const rootDir = reportRoot(dir)
  const judged: JudgedFile[] = []
  let judgeFailures = 0
  for (const c of candidates) {
    try {
      const j = await judgeFile(c.file, c.issues, { ...cfg, cacheDir, rootDir })
      if (j) judged.push(j)
    } catch (err) {
      judgeFailures++
      console.error(`  ✗ ${oneLine(path.relative(dir, c.file))}: ${oneLine(err instanceof Error ? err.message : String(err))}`)
    }
  }

  const all = judged.flatMap(j => j.evaluations.map(e => ({ file: path.relative(dir, j.file), ...e })))
  const avg = all.length ? all.reduce((a, e) => a + e.score, 0) / all.length : 0
  const weak = all.filter(e => e.score <= 2)

  if (format === 'json') {
    process.stdout.write(JSON.stringify({ averageScore: avg, evaluations: all }, null, 2) + '\n')
  } else {
    for (const j of judged) {
      console.log(`  ${oneLine(path.relative(dir, j.file))}${j.cached ? '  (cached)' : ''}`)
      for (const e of j.evaluations) {
        const icon = e.score <= 2 ? '✗' : e.score === 3 ? '⚠' : '✓'
        console.log(`    ${icon} ${e.score}/5 line ${e.line}: ${oneLine(e.test_name)}`)
        console.log(`        ${oneLine(e.reasoning)}`)
        for (const m of e.missing_cases) console.log(`        · missing: ${oneLine(m)}`)
        // every line of the snippet is prefixed, so none of it can be read as a CI command
        if (e.score <= 2 && e.suggested_test) console.log(e.suggested_test.split(/\r?\n|\r/).map(l => `        → ${oneLine(l)}`).join('\n'))
      }
      console.log()
    }
    console.log(`Judge average: ${avg.toFixed(2)}/5 over ${all.length} test(s) · ${weak.length} weak (<=2)\n`)
  }
  // A gate must not pass because the judge could not run: any failed file is a tool error (exit 2), not a clean result.
  if (judgeFailures > 0) { console.error(`judge: ${judgeFailures} file(s) could not be judged`); process.exitCode = 2 }
  else if (minScore !== undefined && all.some(e => e.score < minScore)) process.exitCode = 1
}

async function runJudgeEval(args: string[]): Promise<void> {
  const [labelsPath, dirArg] = args.filter(a => !a.startsWith('--'))
  if (!labelsPath) { console.error('Usage: testpulse judge-eval <labels.json> [tests-dir]  (labels: [{ "file": "rel/path", "name": "test name", "score": 1-5 }])'); process.exit(2) }
  const dir = path.resolve(process.cwd(), dirArg ?? '.')
  const labels = JSON.parse(await readFile(labelsPath, 'utf-8')) as Array<{ file: string; name: string; score: number }>
  const cfg = judgeSetup('judge-eval')
  const cacheDir = defaultCacheDir()
  const rootDir = reportRoot(dir)

  const byFile = new Map<string, typeof labels>()
  for (const l of labels) byFile.set(l.file, [...(byFile.get(l.file) ?? []), l])

  let n = 0, exact = 0, within1 = 0, absErr = 0, missing = 0
  const confusion = new Map<string, number>()
  for (const [file, ls] of byFile) {
    const j = await judgeFile(path.resolve(dir, file), [], { ...cfg, cacheDir, rootDir })
    for (const l of ls) {
      const e = j?.evaluations.find(x => x.test_name === l.name)
      if (!e) { missing++; continue }
      n++
      const d = Math.abs(e.score - l.score)
      if (d === 0) exact++
      if (d <= 1) within1++
      absErr += d
      confusion.set(`${l.score}->${e.score}`, (confusion.get(`${l.score}->${e.score}`) ?? 0) + 1)
    }
  }
  console.log(`\nJudge agreement vs human labels (${n} compared, ${missing} unmatched)`)
  if (n > 0) {
    console.log(`  exact:    ${(100 * exact / n).toFixed(0)}%`)
    console.log(`  within 1: ${(100 * within1 / n).toFixed(0)}%`)
    console.log(`  MAE:      ${(absErr / n).toFixed(2)}`)
    console.log(`  human->judge: ${[...confusion.entries()].sort().map(([k, v]) => `${k}×${v}`).join('  ')}\n`)
  }
}

async function runAiCoverage(args: string[]): Promise<void> {
  let failOn = false
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--fail-on') { if (args[++i] !== 'critical') { console.error('--fail-on must be critical'); process.exit(2) } failOn = true }
    else positional.push(args[i])
  }
  const dir = path.resolve(process.cwd(), positional[0] ?? '.')
  const report = await scanAiAppCoverage(dir)
  console.log(`\nTestpulse — AI app coverage (${report.filesScanned} test files)\n`)
  if (!report.llmApp) {
    console.log('No LLM usage detected in the tests — nothing to check.\n')
    return
  }
  console.log(`Detected: LLM-backed app${report.agentic ? ' with tool use / agents' : ''}\n`)
  for (const c of report.covered) console.log(`  ✓ ${oneLine(c)}`)
  for (const g of report.gaps) console.log(`  ${g.severity === 'critical' ? '✗' : '⚠'} [${g.check}] (OWASP ${g.owasp}) ${oneLine(g.detail)}`)
  console.log()
  if (failOn && report.gaps.some(g => g.severity === 'critical')) process.exitCode = 1
}

async function runAuditMcp(args: string[]): Promise<void> {
  let stdio: string | undefined
  let url: string | undefined
  let testsDir: string | undefined
  let failOn = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--stdio') stdio = args[++i]
    else if (args[i] === '--url') url = args[++i]
    else if (args[i] === '--tests') testsDir = args[++i]
    else if (args[i] === '--fail-on') { if (args[++i] !== 'critical') { console.error('--fail-on must be critical'); process.exit(2) } failOn = true }
  }
  if (!stdio && !url) {
    console.error('Usage: testpulse audit-mcp (--stdio "<command args>" | --url <endpoint>) [--tests <dir>] [--fail-on critical]\nNote: --stdio runs the given command on this machine; only audit servers you trust enough to start.')
    process.exit(2)
  }
  let tools
  try {
    if (stdio) {
      const [cmd, ...cmdArgs] = stdio.split(/\s+/).filter(Boolean)
      tools = await listToolsStdio(cmd, cmdArgs)
    } else {
      tools = await listToolsHttp(url!)
    }
  } catch (err) {
    console.error(`audit-mcp failed: ${err instanceof Error ? err.message : err}`)
    process.exit(2)
  }

  let testedText: string | undefined
  if (testsDir) {
    const { readdir } = await import('fs/promises')
    const base = path.resolve(process.cwd(), testsDir)
    const files = (await readdir(base, { recursive: true })).filter((f): f is string => typeof f === 'string' && /\.(ts|js|py|java|feature|json)$/.test(f) && !/node_modules/.test(f))
    testedText = (await Promise.all(files.map(f => readFile(path.join(base, f), 'utf-8').catch(() => '')))).join('\n')
  }

  const findings = analyseTools(tools, testedText)
  console.log(`\nTestpulse — MCP audit: ${tools.length} tool(s)\n`)
  const order = { critical: 0, warning: 1, info: 2 } as const
  for (const f of [...findings].sort((a, b) => order[a.severity] - order[b.severity])) {
    console.log(`  ${f.severity === 'critical' ? '✗' : f.severity === 'warning' ? '⚠' : 'ℹ'} [${f.check}] ${oneLine(f.tool)}: ${oneLine(f.detail)}`)
  }
  if (findings.length === 0) console.log('  No findings.')
  console.log()
  if (failOn && findings.some(f => f.severity === 'critical')) process.exitCode = 1
}

async function runIngestDocs(args: string[]): Promise<void> {
  let pushUrl: string | undefined
  let project: string | undefined
  let token: string | undefined
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--push') pushUrl = args[++i]
    else if (a === '--project') project = args[++i]
    else if (a === '--token') token = args[++i]
    else positional.push(a)
  }
  const pattern = positional[0]
  if (!pattern || !pushUrl || !project) {
    console.error('Usage: testpulse ingest-docs <path-or-glob> --push <api-url> --project <slug> [--token <token>]')
    process.exit(2)
  }

  const files = await findDocFiles(process.cwd(), pattern)
  if (files.length === 0) {
    console.error(`No .txt / .md / .docx files found matching "${pattern}"`)
    process.exit(2)
  }
  console.log(`\nTestpulse — ingesting ${files.length} document(s)\n`)

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const tok = token ?? process.env.TESTPULSE_TOKEN
  const endpoint = pushUrl.replace(/\/$/, '') + `/api/projects/${encodeURIComponent(project)}/docs`
  assertSafeUploadUrl(endpoint, Boolean(tok))
  if (tok) headers['authorization'] = `Bearer ${tok}`

  let uploaded = 0
  for (const file of files) {
    const parsed = await parseDocFile(file)
    console.log(`  ${parsed.filename} — ${parsed.charCount} chars, ${parsed.chunks.length} chunks`)

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: parsed.filename,
        contentText: parsed.fullText.slice(0, 500_000),
        chunks: parsed.chunks,
        charCount: parsed.charCount,
        source: 'cli-ingest'
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    })
    if (!res.ok) {
      const body = await res.text()
      console.error(`  ✗ upload failed: ${res.status} — ${body}`)
      continue
    }
    uploaded++
  }
  console.log(`\nUploaded ${uploaded}/${files.length} document(s)`)
  if (uploaded < files.length) process.exitCode = 2
}

async function runScanCodebase(args: string[]): Promise<void> {
  let pushUrl: string | undefined
  let project: string | undefined
  let token: string | undefined
  let extract = false
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--push') pushUrl = args[++i]
    else if (a === '--project') project = args[++i]
    else if (a === '--token') token = args[++i]
    else if (a === '--extract') extract = true
    else positional.push(a)
  }
  const targetDir = positional[0]
  if (!targetDir || !pushUrl || !project) {
    console.error('Usage: testpulse scan-codebase <path> --push <api-url> --project <slug> [--extract] [--token <token>]')
    process.exit(2)
  }

  const absolutePath = path.resolve(process.cwd(), targetDir)
  console.log(`\nTestpulse — scanning codebase at ${absolutePath}\n`)

  const files = await scanCodebase(absolutePath)
  if (files.length === 0) {
    console.error('No relevant source files found (controllers, services, models, middleware, config)')
    process.exit(2)
  }

  const byLayer = new Map<string, number>()
  for (const f of files) byLayer.set(f.layer, (byLayer.get(f.layer) ?? 0) + 1)
  console.log(`Found ${files.length} files:`)
  for (const [layer, count] of byLayer) console.log(`  ${layer}: ${count}`)
  console.log()

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const tok = token ?? process.env.TESTPULSE_TOKEN
  const baseUrl = pushUrl.replace(/\/$/, '')
  assertSafeUploadUrl(baseUrl, Boolean(tok))
  if (tok) headers['authorization'] = `Bearer ${tok}`

  if (extract) {
    console.log('Running LLM extraction…')
    const summary = summarizeForPrompt(files)
    const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project)}/codebase-scan`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ codebaseSummary: summary, fileCount: files.length }),
      signal: AbortSignal.timeout(120_000)
    })
    if (!res.ok) {
      const body = await res.text()
      console.error(`Extraction failed: ${res.status} — ${body}`)
      process.exit(2)
    }
    const data = await res.json() as { endpointsFound: number; docsStored: number }
    console.log(`Extracted ${data.endpointsFound} endpoints, stored ${data.docsStored} doc chunks`)
  } else {
    console.log('Storing as project docs (raw mode)…')
    let uploaded = 0
    for (const f of files) {
      const chunks = [{
        index: 0,
        heading: `[${f.layer.toUpperCase()}] ${f.relativePath}`,
        text: f.content.slice(0, 50_000)
      }]
      const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project)}/docs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          filename: `[codebase] ${f.relativePath}`,
          contentText: f.content.slice(0, 500_000),
          chunks,
          charCount: f.content.length,
          source: 'codebase-scan'
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      })
      if (!res.ok) {
        const body = await res.text()
        console.error(`  ✗ upload failed for ${f.relativePath}: ${res.status} — ${body}`)
        continue
      }
      uploaded++
    }
    console.log(`Uploaded ${uploaded}/${files.length} files as project docs`)
    if (uploaded < files.length) {
      process.exitCode = 2
      return
    }
  }

  console.log(`\nDone. Gap analysis will now use this code as context.`)
}

interface AnalyseArgs {
  path: string
  pushUrl?: string
  project?: string
  token?: string
  noExit: boolean
  skipIgnores: boolean
  printFingerprints: boolean
  junit?: string
  format: 'text' | 'sarif' | 'json'
  output?: string
  changedSince?: string
}

function parseAnalyseArgs(argv: string[]): AnalyseArgs {
  const positional: string[] = []
  let pushUrl: string | undefined
  let project: string | undefined
  let noExit = false
  let skipIgnores = false
  let printFingerprints = false
  let junit: string | undefined
  let token: string | undefined
  let format: 'text' | 'sarif' | 'json' = 'text'
  let output: string | undefined
  let changedSince: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--push') pushUrl = argv[++i]
    else if (arg === '--project') project = argv[++i]
    else if (arg === '--token') token = argv[++i]
    else if (arg === '--no-exit') noExit = true
    else if (arg === '--no-ignore') skipIgnores = true
    else if (arg === '--print-fingerprints') printFingerprints = true
    else if (arg === '--junit') junit = argv[++i]
    else if (arg === '--format') {
      const f = argv[++i]
      if (f !== 'text' && f !== 'sarif' && f !== 'json') { console.error('--format must be text, sarif or json'); process.exit(2) }
      format = f
    }
    else if (arg === '--output') output = argv[++i]
    else if (arg === '--changed-since') changedSince = argv[++i]
    else positional.push(arg)
  }

  return { path: positional[0] ?? './e2e', pushUrl, project, token, noExit, skipIgnores, printFingerprints, junit, format, output, changedSince }
}

async function runAnalyse(argv: string[]): Promise<void> {
  const args = parseAnalyseArgs(argv)
  // resolved through symlinks, like the git root that report paths are made relative to
  const absolutePath = canonical(path.resolve(process.cwd(), args.path))

  const machine = args.format !== 'text'
  // machine-readable output goes to stdout when no --output: keep logs on stderr
  const log = machine && !args.output ? console.error : console.log
  const realLog = console.log
  if (machine && !args.output) console.log = console.error

  try {
    log(`\nTestpulse — analyzing ${absolutePath}\n`)

    const outcome = await analyzeDirectory(absolutePath, { skipIgnores: args.skipIgnores })

    if (args.changedSince) {
      const isChanged = changedSinceFilter(args.changedSince, absolutePath)
      outcome.results = outcome.results.filter(r => isChanged(r.file))
      log(`Changed since ${args.changedSince}: ${outcome.results.length} analysed file(s) in diff\n`)
    }

    const summary = reporter(outcome.results, {
      suppressed: outcome.suppressed,
      staleIgnoreFingerprints: outcome.staleIgnoreFingerprints,
      showFingerprints: args.printFingerprints
    })
    // NOTE: console.log stays redirected to stderr until finally so JUnit/push messages cannot corrupt a JSON document on stdout.

    if (machine) {
      const base = reportRoot(absolutePath)
      const doc = args.format === 'sarif'
        ? toSarif(outcome.results, base)
        : toJson(outcome.results, base, summary.score, summary.details)
      const text = JSON.stringify(doc, null, 2)
      if (args.output) {
        writeFileSync(args.output, text)
        realLog(`Wrote ${args.format} report to ${args.output}`)
      } else {
        process.stdout.write(text + '\n')
      }
    }

    let scenarioResults: Awaited<ReturnType<typeof loadJunitResults>>['results'] = []
    if (args.junit) {
      const junit = await loadJunitResults(process.cwd(), args.junit)
      scenarioResults = junit.results
      const passed = scenarioResults.filter(s => s.status === 'pass').length
      const failed = scenarioResults.filter(s => s.status === 'fail' || s.status === 'error').length
      const skipped = scenarioResults.filter(s => s.status === 'skip').length
      console.log(`JUnit: ${junit.files.length} file(s) parsed — ${scenarioResults.length} scenarios (${passed} pass, ${failed} fail, ${skipped} skip)\n`)
    }

    if (args.pushUrl) {
      if (!args.project) {
        console.error('--push requires --project <slug>')
        process.exit(2)
      }
      try {
        await pushRun(outcome.results, summary, {
          url: args.pushUrl,
          projectSlug: args.project,
          endpoints: outcome.endpoints,
          scenarioResults,
          rootDir: reportRoot(absolutePath),
          token: args.token
        })
      } catch (err) {
        console.error(err instanceof Error ? err.message : err)
        process.exitCode = 2
        return
      }
    }

    if (summary.critical > 0 && !args.noExit) process.exitCode = 1
  } finally {
    console.log = realLog
  }
}

async function main(): Promise<void> {
  const raw = process.argv.slice(2)
  if (raw[0] === '--version' || raw[0] === '-v') {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string }
    console.log(pkg.version)
    process.exit(0)
  }
  if (raw[0] === '--help' || raw[0] === '-h') {
    console.log(USAGE)
    process.exit(0)
  }
  if (raw[0] === 'ai-coverage') {
    await runAiCoverage(raw.slice(1))
  } else if (raw[0] === 'audit-mcp') {
    await runAuditMcp(raw.slice(1))
  } else if (raw[0] === 'judge') {
    await runJudge(raw.slice(1))
  } else if (raw[0] === 'judge-eval') {
    await runJudgeEval(raw.slice(1))
  } else if (raw[0] === 'security-coverage') {
    await runSecurityCoverage(raw.slice(1))
  } else if (raw[0] === 'ingest-openapi') {
    await runIngestOpenApi(raw.slice(1))
  } else if (raw[0] === 'ingest-docs') {
    await runIngestDocs(raw.slice(1))
  } else if (raw[0] === 'scan-codebase') {
    await runScanCodebase(raw.slice(1))
  } else {
    await runAnalyse(raw)
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exitCode = 2
})

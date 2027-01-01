#!/usr/bin/env node
import { readFile } from 'fs/promises'

const USAGE = `Usage: testpulse [path] [options]          analyse a directory or file (defaults to ./e2e or .)
       testpulse rules [--framework <fw>] [--category <cat>] [--format text|json]  list static analysis rules
       testpulse init [path] [--baseline] [--force]  detect tests/OpenAPI, create config & CI snippet
       testpulse baseline [path] [--prune] [--output <file>]  snapshot or prune legacy findings baseline
       testpulse mcp [--root <dir>]        start built-in MCP server over stdio
       testpulse security-coverage <path> --openapi <spec> [options]  endpoint x security-test matrix (text|json|sarif|html|markdown, diff, --scaffold)
       testpulse ai-coverage <path> [--fail-on critical]  OWASP LLM test coverage
       testpulse audit-mcp (--stdio "<cmd args>" | --url <endpoint>) [--tests <dir>] [--fail-on critical]  audit an MCP server's tools
       testpulse judge <path> [--changed-since <ref>] [--max-files N] [--min-score 1-5]  LLM review (Anthropic or OpenAI-compatible)
       testpulse judge-eval <labels.json> [dir]  agreement of the judge with human scores
       testpulse ingest-openapi <file> [options]  upload an OpenAPI spec as coverage targets
       testpulse ingest-docs <path-or-glob> [options]  ingest business docs for dashboard context
       testpulse scan-codebase <path> [options]  scan app source code for dashboard context

Analyse options:
  --push <api-url>            POST results to a Testpulse API
  --project <slug>            project slug (required with --push / ingest-openapi)
  --token <token>             project token (or TESTPULSE_TOKEN env var)
  --min-score <0-100>         exit 1 if quality score is below threshold
  --fail-on <critical|warning>  minimum severity that exits 1 (default: critical)
  --no-exit                   don't exit non-zero on findings, threshold, or parse errors
  --no-ignore                 ignore .testpulse/ignores.json (show everything)
  --no-inline-ignore          ignore inline testpulse-disable-next-line comments
  --baseline [file]           apply baseline file (auto-applied when .testpulse/baseline.json exists)
  --no-baseline               disable automatic .testpulse/baseline.json filtering
  --print-fingerprints        show each issue's fingerprint inline
  --junit <glob>              parse JUnit XML result files and push per-scenario pass/fail
  --format <text|sarif|json|html|markdown>  output format (default text)
  --output <file>             write report output to a file instead of stdout
  --json-output <file>        additionally write JSON report to a file in the same run
  --sarif-output <file>       additionally write SARIF report to a file in the same run
  --changed-since <ref>       only report files changed vs a git ref (e.g. origin/main)
  -v, --version               print CLI version and exit
  -h, --help                  show this help

Config files (project root):
  .testpulse/ignores.json     list of { fingerprint, rule?, reason? } to suppress
  .testpulse/baseline.json    ratchet baseline of legacy issue fingerprints (non-blocking)
  .testpulse/config.json      { rules?: {<name>: "off" | { off?, severity? }},
                                ignoreFiles?: [<glob>, ...],
                                requireIgnoreReason?: boolean,
                                scanUnitTests?: boolean }`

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

  switch (raw[0]) {
    case 'rules': {
      const { runRules } = await import('./commands/rules.js')
      await runRules(raw.slice(1))
      break
    }
    case 'mcp': {
      const { runMcp } = await import('./commands/mcp.js')
      await runMcp(raw.slice(1))
      break
    }
    case 'init': {
      const { runInit } = await import('./commands/init.js')
      await runInit(raw.slice(1))
      break
    }
    case 'baseline': {
      const { runBaseline } = await import('./commands/baseline.js')
      await runBaseline(raw.slice(1))
      break
    }
    case 'ai-coverage': {
      const { runAiCoverage } = await import('./commands/ai-coverage.js')
      await runAiCoverage(raw.slice(1))
      break
    }
    case 'audit-mcp': {
      const { runAuditMcp } = await import('./commands/audit-mcp.js')
      await runAuditMcp(raw.slice(1))
      break
    }
    case 'judge': {
      const { runJudge } = await import('./commands/judge.js')
      await runJudge(raw.slice(1))
      break
    }
    case 'judge-eval': {
      const { runJudgeEval } = await import('./commands/judge.js')
      await runJudgeEval(raw.slice(1))
      break
    }
    case 'security-coverage': {
      const { runSecurityCoverage } = await import('./commands/security-coverage.js')
      await runSecurityCoverage(raw.slice(1))
      break
    }
    case 'ingest-openapi': {
      const { runIngestOpenApi } = await import('./commands/ingest.js')
      await runIngestOpenApi(raw.slice(1))
      break
    }
    case 'ingest-docs': {
      const { runIngestDocs } = await import('./commands/ingest.js')
      await runIngestDocs(raw.slice(1))
      break
    }
    case 'scan-codebase': {
      const { runScanCodebase } = await import('./commands/ingest.js')
      await runScanCodebase(raw.slice(1))
      break
    }
    default: {
      const { runAnalyse } = await import('./commands/analyse.js')
      await runAnalyse(raw)
      break
    }
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exitCode = 2
})

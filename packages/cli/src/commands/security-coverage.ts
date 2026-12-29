import { existsSync } from 'fs'
import path from 'path'
import { analyzeDirectory } from '../analyzer.js'
import { diffOpenApiTargets, parseOpenApiFile } from '../openapi.js'
import { securityCoverageToHtml } from '../reporter/html.js'
import { securityCoverageToMarkdown } from '../reporter/markdown.js'
import { securityCoverageToSarif } from '../reporter/sarif.js'
import { computeSecurityCoverage, printMatrix } from '../security/coverage.js'
import { scaffoldSecurityTests, type ScaffoldFramework } from '../security/scaffold.js'
import { oneLine } from '../utils/text.js'
import { canonical, parseStrictArgs, readOpenApiAtRef, reportRoot, validateGitRef, writeReportFile } from './shared.js'

const USAGE = `Usage: testpulse security-coverage <tests-path> --openapi <spec.yaml|json> [options]

Options:
  --openapi <file>                        OpenAPI 3.x specification (.yaml, .yml, .json) [required]
  --format <text|json|sarif|html|markdown>  output format (default: text)
  --output <file>                         write json, sarif, html, markdown, or scaffold output to a file
  --json-output <file>           additionally write JSON report to a file in the same run
  --sarif-output <file>          additionally write SARIF report to a file in the same run
  --fail-on <critical|warning>   exit 1 on gaps at or above this severity
  --min-coverage <0-100>         exit 1 when security coverage percentage is below threshold
  --openapi-base <ref>           only report gaps for endpoints added/modified vs a git ref
  --changed-since <ref>          alias for --openapi-base <ref>
  --scaffold [playwright|karate] generate deterministic skeleton tests for missing security checks`

function normalizeScaffoldArg(argv: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--scaffold') {
      const next = argv[i + 1]
      const isFrameworkLike = Boolean(
        next &&
        !next.startsWith('-') &&
        (next === 'playwright' || next === 'karate' || (!existsSync(next) && !/[\\/]/.test(next) && !next.startsWith('.')))
      )
      if (isFrameworkLike) {
        out.push('--scaffold-framework', next)
        i++
      } else {
        out.push('--scaffold-auto')
      }
    } else if (a.startsWith('--scaffold=')) {
      out.push('--scaffold-framework', a.slice('--scaffold='.length))
    } else {
      out.push(a)
    }
  }
  return out
}

export async function runSecurityCoverage(argv: string[]): Promise<void> {
  const normalized = normalizeScaffoldArg(argv)
  const { values, positionals } = parseStrictArgs(normalized, {
    openapi: { type: 'string' },
    format: { type: 'string' },
    output: { type: 'string' },
    'json-output': { type: 'string' },
    'sarif-output': { type: 'string' },
    'fail-on': { type: 'string' },
    'min-coverage': { type: 'string' },
    'openapi-base': { type: 'string' },
    'changed-since': { type: 'string' },
    'scaffold-auto': { type: 'boolean' },
    'scaffold-framework': { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }, USAGE)

  if (values.help) {
    console.log(USAGE)
    return
  }

  if (positionals.length > 1) {
    console.error(`Unexpected extra argument(s): ${positionals.slice(1).join(' ')}\n\n${USAGE}`)
    process.exit(2)
  }

  const dir = positionals[0]
  const spec = typeof values.openapi === 'string' ? values.openapi : undefined
  if (!dir || !spec) {
    console.error(USAGE)
    process.exit(2)
  }

  const rawFormat = typeof values.format === 'string' ? values.format : 'text'
  if (rawFormat !== 'text' && rawFormat !== 'json' && rawFormat !== 'sarif' && rawFormat !== 'html' && rawFormat !== 'markdown') {
    console.error('--format must be text, json, sarif, html or markdown')
    process.exit(2)
  }
  const format: 'text' | 'json' | 'sarif' | 'html' | 'markdown' = rawFormat

  let failOn: 'critical' | 'warning' | undefined
  if (typeof values['fail-on'] === 'string') {
    if (values['fail-on'] !== 'critical' && values['fail-on'] !== 'warning') {
      console.error('--fail-on must be critical or warning')
      process.exit(2)
    }
    failOn = values['fail-on']
  }

  let minCoverage: number | undefined
  if (typeof values['min-coverage'] === 'string') {
    minCoverage = Number(values['min-coverage'])
    if (!Number.isFinite(minCoverage) || !(minCoverage >= 0 && minCoverage <= 100)) {
      console.error('--min-coverage must be 0-100')
      process.exit(2)
    }
  }

  let scaffoldChoice: ScaffoldFramework | 'auto' | undefined
  if (values['scaffold-auto'] === true) {
    scaffoldChoice = 'auto'
  } else if (typeof values['scaffold-framework'] === 'string') {
    if (values['scaffold-framework'] !== 'playwright' && values['scaffold-framework'] !== 'karate') {
      console.error('--scaffold must be playwright or karate')
      process.exit(2)
    }
    scaffoldChoice = values['scaffold-framework']
  }

  const output = typeof values.output === 'string' ? values.output : undefined
  const jsonOutput = typeof values['json-output'] === 'string' ? values['json-output'] : undefined
  const sarifOutput = typeof values['sarif-output'] === 'string' ? values['sarif-output'] : undefined
  const baseRef = typeof values['openapi-base'] === 'string'
    ? values['openapi-base']
    : typeof values['changed-since'] === 'string'
      ? values['changed-since']
      : undefined
  const baseFlag = typeof values['openapi-base'] === 'string' ? '--openapi-base' : '--changed-since'

  const specFile = canonical(path.resolve(process.cwd(), spec))
  const testsDir = canonical(path.resolve(process.cwd(), dir))
  const rootDir = reportRoot(path.dirname(specFile))

  let targets = await parseOpenApiFile(specFile)
  const totalOperations = targets.length
  if (baseRef) {
    validateGitRef(baseRef, baseFlag)
    let baseTargets: Awaited<ReturnType<typeof readOpenApiAtRef>>
    try {
      baseTargets = await readOpenApiAtRef(specFile, baseRef)
    } catch (err) {
      console.error(`${baseFlag} failed: ${err instanceof Error ? err.message : String(err)}`)
      process.exit(2)
    }
    targets = diffOpenApiTargets(targets, baseTargets)
  }

  const outcome = await analyzeDirectory(testsDir, { skipIgnores: true, endpointsOnly: true })
  const parseErrors = outcome.results
    .filter((r): r is typeof r & { parseError: string } => Boolean(r.parseError))
    .map(r => ({
      file: path.relative(rootDir, r.file).replace(/\\/g, '/') || path.basename(r.file),
      error: r.parseError
    }))
  const report = computeSecurityCoverage(targets, outcome.endpoints)

  if (scaffoldChoice) {
    for (const pe of parseErrors) {
      console.error(`testpulse warning: failed to parse ${pe.file}: ${oneLine(pe.error)}`)
    }
    const detectedFramework: ScaffoldFramework = scaffoldChoice === 'auto'
      ? (outcome.results.some(r => r.file.endsWith('.feature')) && !outcome.results.some(r => /\.[jt]sx?$/.test(r.file)) ? 'karate' : 'playwright')
      : scaffoldChoice
    const generated = scaffoldSecurityTests(report.gaps, targets, detectedFramework)
    if (output) {
      writeReportFile(output, generated)
      console.log(`Wrote ${detectedFramework} security test scaffold to ${output}`)
    } else {
      process.stdout.write(generated)
    }
    return
  }

  const diffMeta = baseRef ? { baseRef, changedOperations: targets.length, totalOperations } : undefined
  const enrichedReport = {
    ...report,
    ...(diffMeta ? { diff: diffMeta } : {}),
    ...(parseErrors.length > 0 ? { parseErrors } : {})
  }

  if (parseErrors.length > 0 && format !== 'json') {
    for (const pe of parseErrors) {
      console.error(`testpulse warning: failed to parse ${pe.file}: ${oneLine(pe.error)}`)
    }
  }

  if (format === 'json') {
    const text = JSON.stringify(enrichedReport, null, 2)
    if (output) {
      writeReportFile(output, text)
      console.log(`Wrote json report to ${output}`)
    } else {
      process.stdout.write(text + '\n')
    }
  } else if (format === 'sarif') {
    const sarif = securityCoverageToSarif(report, specFile, rootDir)
    const text = JSON.stringify(sarif, null, 2)
    if (output) {
      writeReportFile(output, text)
      console.log(`Wrote sarif report to ${output}`)
    } else {
      process.stdout.write(text + '\n')
    }
  } else if (format === 'html') {
    const text = securityCoverageToHtml(report, specFile, rootDir, diffMeta)
    if (output) {
      writeReportFile(output, text)
      console.log(`Wrote html report to ${output}`)
    } else {
      process.stdout.write(text + '\n')
    }
  } else if (format === 'markdown') {
    const text = securityCoverageToMarkdown(report, diffMeta)
    if (output) {
      writeReportFile(output, text)
      console.log(`Wrote markdown report to ${output}`)
    } else {
      process.stdout.write(text.endsWith('\n') ? text : text + '\n')
    }
  } else {
    const diffLabel = baseRef ? `, diff vs ${baseRef}: ${targets.length}/${totalOperations} changed` : ''
    console.log(`\nTestpulse — security coverage (${targets.length} operations${diffLabel}, ${outcome.endpoints.length} test calls)\n`)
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

  if (jsonOutput) {
    writeReportFile(jsonOutput, JSON.stringify(enrichedReport, null, 2))
  }
  if (sarifOutput) {
    writeReportFile(sarifOutput, JSON.stringify(securityCoverageToSarif(report, specFile, rootDir), null, 2))
  }

  const blocking = failOn === 'critical'
    ? report.gaps.some(g => g.severity === 'critical')
    : failOn === 'warning'
      ? report.gaps.some(g => g.severity !== 'info')
      : false
  const belowMin = minCoverage !== undefined && report.coveragePct < minCoverage
  const allParseFailed = parseErrors.length > 0 && outcome.results.every(r => Boolean(r.parseError))
  const gateWithParseErrors = parseErrors.length > 0 && (minCoverage !== undefined || failOn !== undefined)
  // exitCode, not exit(): exiting at once cuts off output still queued for a pipe
  if (allParseFailed || gateWithParseErrors) {
    process.exitCode = 2
  } else if (blocking || belowMin) {
    process.exitCode = 1
  }
}

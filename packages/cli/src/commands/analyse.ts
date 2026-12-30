import { readFileSync, statSync } from 'fs'
import path from 'path'
import { analyzeDirectory } from '../analyzer.js'
import { loadJunitResults } from '../junit.js'
import { pushRun } from '../pusher.js'
import { reporter, type BaselineSummary } from '../reporter/index.js'
import { toHtml } from '../reporter/html.js'
import { toMarkdown } from '../reporter/markdown.js'
import { toJson, toSarif } from '../reporter/sarif.js'
import { collectFailedRelFiles, createDirectoryScopeMatcher, partitionWithBaseline, readBaselineFile, type BaselineFile } from '../utils/baseline.js'
import { redactSecrets } from '../utils/redact.js'
import { oneLine } from '../utils/text.js'
import { isInsideBoundary } from '../utils/walk.js'
import { canonical, changedSinceFilter, gitRoot, parseStrictArgs, reportRoot, resolveDefaultTargetPath, writeReportFile } from './shared.js'

const USAGE = `Usage: testpulse [path] [options]

Options:
  --push <api-url>            POST results to a Testpulse API
  --project <slug>            project slug (required with --push)
  --token <token>             project token (or TESTPULSE_TOKEN env var)
  --min-score <0-100>         exit 1 if quality score is below threshold
  --fail-on <critical|warning>  minimum severity that exits 1 (default: critical)
  --no-exit                   don't exit non-zero on findings, threshold, or parse errors
  --no-ignore                 ignore .testpulse/ignores.json
  --no-inline-ignore          ignore inline testpulse-disable-next-line comments
  --baseline [file]           apply baseline file (default: .testpulse/baseline.json; auto-applied if present)
  --no-baseline               disable automatic .testpulse/baseline.json filtering
  --print-fingerprints        show each issue's fingerprint inline
  --junit <glob>              parse JUnit XML result files and push per-scenario pass/fail
  --format <text|sarif|json|html|markdown>  output format (default: text)
  --output <file>             write report output to a file instead of stdout
  --json-output <file>        additionally write JSON report to a file in the same run
  --sarif-output <file>       additionally write SARIF report to a file in the same run
  --changed-since <ref>       only report files changed vs a git ref (e.g. origin/main)
  -v, --version               print version and exit
  -h, --help                  show this help`

/**
 * Normalize optional-value `--baseline` flag so both `--baseline` (no file arg)
 * and `--baseline path/to/baseline.json` work cleanly with strict `util.parseArgs`.
 */
function normalizeBaselineArg(argv: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--baseline') {
      const next = argv[i + 1]
      if (next && !next.startsWith('-') && next.endsWith('.json')) {
        out.push('--baseline-file', next)
        i++
      } else {
        out.push('--baseline')
      }
    } else if (a.startsWith('--baseline=')) {
      const value = a.slice('--baseline='.length)
      if (!value) {
        console.error('--baseline= requires a non-empty file path')
        process.exit(2)
      }
      out.push('--baseline-file', value)
    } else {
      out.push(a)
    }
  }
  return out
}

export async function runAnalyse(argv: string[]): Promise<void> {
  const normalized = normalizeBaselineArg(argv)
  const { values, positionals } = parseStrictArgs(normalized, {
    push: { type: 'string' },
    project: { type: 'string' },
    token: { type: 'string' },
    'min-score': { type: 'string' },
    'fail-on': { type: 'string' },
    'no-exit': { type: 'boolean' },
    'no-ignore': { type: 'boolean' },
    'no-inline-ignore': { type: 'boolean' },
    baseline: { type: 'boolean' },
    'baseline-file': { type: 'string' },
    'no-baseline': { type: 'boolean' },
    'print-fingerprints': { type: 'boolean' },
    junit: { type: 'string' },
    format: { type: 'string' },
    output: { type: 'string' },
    'json-output': { type: 'string' },
    'sarif-output': { type: 'string' },
    'changed-since': { type: 'string' },
    version: { type: 'boolean', short: 'v' },
    help: { type: 'boolean', short: 'h' }
  }, USAGE)

  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version?: string }
    console.log(pkg.version ?? '0.0.0')
    return
  }

  if (values.help) {
    console.log(USAGE)
    return
  }

  const rawFormat = typeof values.format === 'string' ? values.format : 'text'
  if (rawFormat !== 'text' && rawFormat !== 'sarif' && rawFormat !== 'json' && rawFormat !== 'html' && rawFormat !== 'markdown') {
    console.error('--format must be text, sarif, json, html or markdown')
    process.exit(2)
  }
  const format: 'text' | 'sarif' | 'json' | 'html' | 'markdown' = rawFormat

  let minScore: number | undefined
  if (typeof values['min-score'] === 'string') {
    const rawMin = values['min-score'].trim()
    const parsedMin = Number(rawMin)
    if (!rawMin || !Number.isFinite(parsedMin) || parsedMin < 0 || parsedMin > 100) {
      console.error('--min-score must be a number between 0 and 100')
      process.exit(2)
    }
    minScore = parsedMin
  }

  const rawFailOn = typeof values['fail-on'] === 'string' ? values['fail-on'] : 'critical'
  if (rawFailOn !== 'critical' && rawFailOn !== 'warning') {
    console.error('--fail-on must be critical or warning')
    process.exit(2)
  }
  const failOn: 'critical' | 'warning' = rawFailOn
  const output = typeof values.output === 'string' ? values.output : undefined
  const jsonOutput = typeof values['json-output'] === 'string' ? values['json-output'] : undefined
  const sarifOutput = typeof values['sarif-output'] === 'string' ? values['sarif-output'] : undefined
  const pushUrl = typeof values.push === 'string' ? values.push : undefined
  const project = typeof values.project === 'string' ? values.project : undefined
  const token = typeof values.token === 'string' ? values.token : undefined
  const junitGlob = typeof values.junit === 'string' ? values.junit : undefined
  const changedSince = typeof values['changed-since'] === 'string' ? values['changed-since'] : undefined
  const noExit = values['no-exit'] === true
  const skipIgnores = values['no-ignore'] === true
  const skipInlineIgnores = values['no-inline-ignore'] === true
  const noBaseline = values['no-baseline'] === true
  const explicitBaselineFlag = values.baseline === true
  const explicitBaselineFile = typeof values['baseline-file'] === 'string' ? values['baseline-file'] : undefined
  const printFingerprints = values['print-fingerprints'] === true

  if (positionals.length > 1) {
    console.error(`Unexpected extra argument(s): ${positionals.slice(1).join(' ')}\n\n${USAGE}`)
    process.exit(2)
  }

  const targetArg = positionals[0] ?? resolveDefaultTargetPath()
  // resolved through symlinks, like the git root that report paths are made relative to
  const absolutePath = canonical(path.resolve(process.cwd(), targetArg))

  const machine = format !== 'text'
  // machine-readable output goes to stdout when no --output: keep logs on stderr
  const log = machine && !output ? console.error : console.log
  const realLog = console.log
  if (machine && !output) console.log = console.error

  try {
    // Validate --changed-since ref before paying for full static analysis.
    const isChanged = changedSince ? changedSinceFilter(changedSince, absolutePath) : null

    log(`\nTestpulse — analyzing ${absolutePath}\n`)

    const outcome = await analyzeDirectory(absolutePath, {
      skipIgnores,
      skipInlineIgnores,
      ...(isChanged ? { fileFilter: isChanged } : {})
    })

    for (const warning of outcome.config.configWarnings) {
      console.error(`testpulse warning: ${warning}`)
    }

    if (isChanged) {
      outcome.endpoints = outcome.endpoints.filter(e => isChanged(e.file))
      log(`Changed since ${changedSince}: ${outcome.results.length} analysed file(s) in diff\n`)
    }

    let activeResults = outcome.results
    let baselineSummary: BaselineSummary | undefined
    const targetIsFile = (() => {
      try { return statSync(absolutePath).isFile() } catch { return false }
    })()

    if (!noBaseline) {
      const baselinePath = explicitBaselineFile
        ? path.resolve(process.cwd(), explicitBaselineFile)
        : outcome.config.baselinePath
          ?? (explicitBaselineFlag ? path.join(gitRoot(absolutePath) ?? process.cwd(), '.testpulse', 'baseline.json') : null)

      if (baselinePath) {
        const fingerprintBase = outcome.config.configDir
          ? path.dirname(outcome.config.configDir)
          : (gitRoot(absolutePath) ?? reportRoot(absolutePath))
        let baseline: BaselineFile | null
        try {
          baseline = await readBaselineFile(
            baselinePath,
            explicitBaselineFile ? undefined : { rootBoundary: fingerprintBase }
          )
        } catch (err) {
          console.error(oneLine(redactSecrets(err instanceof Error ? err.message : String(err))))
          process.exit(2)
        }
        if (!baseline) {
          if (explicitBaselineFile || explicitBaselineFlag) {
            console.error(`Could not read baseline file at ${baselinePath}`)
            process.exit(2)
          }
        } else {
          const baselineRoot = canonical(
            path.basename(path.dirname(baselinePath)) === '.testpulse'
              ? path.dirname(path.dirname(baselinePath))
              : (outcome.config.configDir ? path.dirname(outcome.config.configDir) : (gitRoot(absolutePath) ?? reportRoot(absolutePath)))
          )
          const partialScan = Boolean(changedSince) || targetIsFile || !isInsideBoundary(absolutePath, baselineRoot)
          const inDirScope = createDirectoryScopeMatcher(absolutePath, baselineRoot)
          const failedFiles = collectFailedRelFiles(outcome.results, baselineRoot)
          const part = partitionWithBaseline(outcome.results, baseline, {
            partialScan,
            inScope: entry => inDirScope(entry.file),
            failedFiles
          })
          activeResults = part.newResults
          baselineSummary = {
            existingCount: part.existingCount,
            resolvedCount: part.resolvedFingerprints.length,
            baselineTotal: part.baselineTotal
          }
        }
      }
    }

    const summary = reporter(activeResults, {
      suppressed: outcome.suppressed,
      inlineSuppressed: outcome.inlineSuppressed,
      inlineSuppressedMissingReason: outcome.inlineSuppressedMissingReason,
      staleIgnoreFingerprints: outcome.staleIgnoreFingerprints,
      showFingerprints: printFingerprints,
      baseline: baselineSummary
    })
    // NOTE: console.log stays redirected to stderr until finally so JUnit/push messages cannot corrupt a JSON document on stdout.

    const base = reportRoot(absolutePath)
    const jsonMeta = {
      suppressed: outcome.suppressed,
      inlineSuppressed: outcome.inlineSuppressed,
      ...(baselineSummary ? {
        baseline: {
          existing: baselineSummary.existingCount,
          resolved: baselineSummary.resolvedCount,
          total: baselineSummary.baselineTotal
        }
      } : {})
    }

    if (machine) {
      let text: string
      if (format === 'html') {
        text = toHtml(activeResults, base, summary.score, summary.details, jsonMeta)
      } else if (format === 'markdown') {
        text = toMarkdown(activeResults, base, summary.score, summary.details, jsonMeta)
      } else {
        const doc = format === 'sarif'
          ? toSarif(activeResults, base)
          : toJson(activeResults, base, summary.score, summary.details, jsonMeta)
        text = JSON.stringify(doc, null, 2)
      }
      if (output) {
        writeReportFile(output, text)
        realLog(`Wrote ${format} report to ${output}`)
      } else {
        process.stdout.write(text.endsWith('\n') ? text : text + '\n')
      }
    }

    if (jsonOutput) {
      const jsonDoc = toJson(activeResults, base, summary.score, summary.details, jsonMeta)
      writeReportFile(jsonOutput, JSON.stringify(jsonDoc, null, 2))
    }

    if (sarifOutput) {
      const sarifDoc = toSarif(activeResults, base)
      writeReportFile(sarifOutput, JSON.stringify(sarifDoc, null, 2))
    }

    let scenarioResults: Awaited<ReturnType<typeof loadJunitResults>>['results'] = []
    if (junitGlob) {
      const junit = await loadJunitResults(process.cwd(), junitGlob)
      scenarioResults = junit.results
      const passed = scenarioResults.filter(s => s.status === 'pass').length
      const failed = scenarioResults.filter(s => s.status === 'fail' || s.status === 'error').length
      const skipped = scenarioResults.filter(s => s.status === 'skip').length
      console.log(`JUnit: ${junit.files.length} file(s) parsed — ${scenarioResults.length} scenarios (${passed} pass, ${failed} fail, ${skipped} skip)\n`)
    }

    if (pushUrl) {
      if (!project) {
        console.error('--push requires --project <slug>')
        process.exit(2)
      }
      try {
        await pushRun(activeResults, summary, {
          url: pushUrl,
          projectSlug: project,
          endpoints: outcome.endpoints,
          scenarioResults,
          rootDir: base,
          token
        })
      } catch (err) {
        console.error(err instanceof Error ? err.message : err)
        process.exitCode = 2
        return
      }
    }

    if (!noExit) {
      const parseErrorCount = activeResults.filter(r => Boolean(r.parseError)).length
      if (activeResults.length > 0 && parseErrorCount >= activeResults.length) {
        console.error(`testpulse: all ${activeResults.length} analysed file(s) failed to parse — cannot evaluate quality gate`)
        process.exitCode = 2
      } else {
        const warningCount = activeResults.reduce(
          (n, r) => n + r.issues.filter(i => i.severity === 'warning').length,
          0
        )
        const failedBySeverity = failOn === 'warning'
          ? summary.critical > 0 || warningCount > 0
          : summary.critical > 0
        const failedByMinScore = minScore !== undefined && summary.score < minScore
        if (failedByMinScore) {
          console.error(`Quality gate failed: score ${summary.score}/100 is below --min-score ${minScore}`)
        }
        if (failedBySeverity && failOn === 'warning' && summary.critical === 0 && warningCount > 0) {
          console.error(`Quality gate failed: ${warningCount} warning issue(s) found (--fail-on warning)`)
        }
        if (failedBySeverity || failedByMinScore) {
          process.exitCode = 1
        }
      }
    }
  } finally {
    console.log = realLog
  }
}

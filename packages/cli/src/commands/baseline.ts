import { statSync } from 'fs'
import path from 'path'
import { analyzeDirectory } from '../analyzer.js'
import { collectFailedRelFiles, createBaselineFile, createDirectoryScopeMatcher, pruneBaseline, readBaselineFile, writeBaselineFile, type BaselineFile } from '../utils/baseline.js'
import { redactSecrets } from '../utils/redact.js'
import { oneLine } from '../utils/text.js'
import { isInsideBoundary } from '../utils/walk.js'
import { canonical, gitRoot, parseStrictArgs, resolveDefaultTargetPath } from './shared.js'

const USAGE = `Usage: testpulse baseline [path] [options]

Options:
  --prune              remove fixed findings from existing .testpulse/baseline.json (never adds new ones)
  --output <file>      custom baseline file path (default: .testpulse/baseline.json)
  --no-ignore          ignore .testpulse/ignores.json when computing baseline
  --no-inline-ignore   ignore inline testpulse-disable-next-line comments`

export async function runBaseline(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    prune: { type: 'boolean' },
    output: { type: 'string' },
    'no-ignore': { type: 'boolean' },
    'no-inline-ignore': { type: 'boolean' },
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

  const targetArg = positionals[0] ?? resolveDefaultTargetPath()
  const absolutePath = canonical(path.resolve(process.cwd(), targetArg))
  const targetIsFile = (() => {
    try { return statSync(absolutePath).isFile() } catch { return false }
  })()
  if (values.prune === true && targetIsFile) {
    console.error('Cannot --prune baseline on a single file; pass a directory')
    process.exit(2)
  }
  const targetDir = targetIsFile ? path.dirname(absolutePath) : absolutePath
  const gitTop = gitRoot(absolutePath)
  const projectBase = gitTop ?? process.cwd()
  const explicitOutput = typeof values.output === 'string' ? path.resolve(process.cwd(), values.output) : null
  const fallbackAnchor = gitTop
    ? gitTop
    : (!explicitOutput && isInsideBoundary(canonical(targetDir), canonical(projectBase)) ? projectBase : targetDir)
  const outcome = await analyzeDirectory(absolutePath, {
    skipIgnores: values['no-ignore'] === true,
    skipInlineIgnores: values['no-inline-ignore'] === true,
    fingerprintRoot: fallbackAnchor
  })

  for (const warning of outcome.config.configWarnings) {
    console.error(`testpulse warning: ${warning}`)
  }

  const root = outcome.config.configDir ? path.dirname(outcome.config.configDir) : fallbackAnchor
  const baselineFile = explicitOutput
    ?? outcome.config.baselinePath
    ?? (outcome.config.configDir ? path.join(outcome.config.configDir, 'baseline.json') : path.join(projectBase, '.testpulse', 'baseline.json'))

  if (values.prune === true) {
    let existing: BaselineFile | null
    try {
      existing = await readBaselineFile(baselineFile, explicitOutput ? undefined : { rootBoundary: root })
    } catch (err) {
      console.error(oneLine(redactSecrets(err instanceof Error ? err.message : String(err))))
      process.exit(2)
    }
    if (!existing) {
      console.error(`No baseline file found at ${baselineFile}. Run \`testpulse baseline ${targetArg}\` first.`)
      process.exit(2)
    }
    const inDirScope = createDirectoryScopeMatcher(targetDir, root)
    const inScope = !isInsideBoundary(canonical(targetDir), canonical(root))
      ? () => false
      : (entry: { file?: string }) => inDirScope(entry.file)
    const failedFiles = collectFailedRelFiles(outcome.results, root)
    const { updated, prunedCount } = pruneBaseline(existing, outcome.results, undefined, { inScope, failedFiles })
    await writeBaselineFile(baselineFile, updated)
    console.log(`\nTestpulse baseline pruned: removed ${prunedCount} fixed entry(ies), ${updated.count} remaining in ${path.relative(process.cwd(), baselineFile) || baselineFile}\n`)
    return
  }

  const baseline = createBaselineFile(outcome.results, root)
  await writeBaselineFile(baselineFile, baseline)
  console.log(`\nTestpulse baseline saved: ${baseline.count} finding(s) recorded in ${path.relative(process.cwd(), baselineFile) || baselineFile}\n`)
}

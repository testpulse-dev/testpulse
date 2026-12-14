import path from 'path'
import { analyzeDirectory } from '../analyzer.js'
import { createBaselineFile, pruneBaseline, readBaselineFile, writeBaselineFile } from '../utils/baseline.js'
import { canonical, gitRoot, parseStrictArgs, reportRoot } from './shared.js'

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

  const targetArg = positionals[0] ?? './e2e'
  const absolutePath = canonical(path.resolve(process.cwd(), targetArg))
  const outcome = await analyzeDirectory(absolutePath, {
    skipIgnores: values['no-ignore'] === true,
    skipInlineIgnores: values['no-inline-ignore'] === true
  })

  const root = reportRoot(absolutePath)
  const projectBase = gitRoot(absolutePath) ?? process.cwd()
  const baselineFile = typeof values.output === 'string'
    ? path.resolve(process.cwd(), values.output)
    : outcome.config.baselinePath
      ?? (outcome.config.configDir ? path.join(outcome.config.configDir, 'baseline.json') : path.join(projectBase, '.testpulse', 'baseline.json'))

  if (values.prune === true) {
    const existing = await readBaselineFile(baselineFile)
    if (!existing) {
      console.error(`No baseline file found at ${baselineFile}. Run \`testpulse baseline ${targetArg}\` first.`)
      process.exit(2)
    }
    const { updated, prunedCount } = pruneBaseline(existing, outcome.results)
    await writeBaselineFile(baselineFile, updated)
    console.log(`\nTestpulse baseline pruned: removed ${prunedCount} fixed entry(ies), ${updated.count} remaining in ${path.relative(process.cwd(), baselineFile) || baselineFile}\n`)
    return
  }

  const baseline = createBaselineFile(outcome.results, root)
  await writeBaselineFile(baselineFile, baseline)
  console.log(`\nTestpulse baseline saved: ${baseline.count} finding(s) recorded in ${path.relative(process.cwd(), baselineFile) || baselineFile}\n`)
}

import path from 'path'
import { scanAiAppCoverage } from '../security/ai-app-coverage.js'
import { oneLine } from '../utils/text.js'
import { parseStrictArgs } from './shared.js'

const USAGE = 'Usage: testpulse ai-coverage [path] [--fail-on critical]'

export async function runAiCoverage(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    'fail-on': { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }, USAGE)

  if (values.help) {
    console.log(USAGE)
    return
  }

  let failOn = false
  if (typeof values['fail-on'] === 'string') {
    if (values['fail-on'] !== 'critical') {
      console.error('--fail-on must be critical')
      process.exit(2)
    }
    failOn = true
  }

  const dir = path.resolve(process.cwd(), positionals[0] ?? '.')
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

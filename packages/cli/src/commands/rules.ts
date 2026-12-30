import { RULE_REGISTRY, type RuleFramework } from '../rule-registry.js'
import type { RuleCategory } from '../types.js'
import { parseStrictArgs } from './shared.js'

const VALID_FRAMEWORKS = new Set<RuleFramework>([
  'playwright',
  'karate',
  'cucumber',
  'selenium',
  'cypress',
  'vitest',
  'jest'
])

const VALID_CATEGORIES = new Set<RuleCategory>([
  'ai-slop',
  'security-hygiene',
  'security-coverage',
  'ai-app'
])

const USAGE = `Usage: testpulse rules [options]

List all static analysis rules from the Testpulse rule registry.

Options:
  --framework <fw>      filter by framework (${[...VALID_FRAMEWORKS].join('|')})
  --category <cat>      filter by category (${[...VALID_CATEGORIES].join('|')})
  --format <text|json>  output format (default: text)
  -h, --help            show this help`

export async function runRules(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    framework: { type: 'string' },
    category: { type: 'string' },
    format: { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }, USAGE)

  if (values.help) {
    console.log(USAGE)
    return
  }

  if (positionals.length > 0) {
    console.error(`Unexpected extra argument(s): ${positionals.join(' ')}\n\n${USAGE}`)
    process.exit(2)
  }

  const rawFramework = typeof values.framework === 'string' ? values.framework.trim().toLowerCase() : undefined
  if (rawFramework !== undefined && !VALID_FRAMEWORKS.has(rawFramework as RuleFramework)) {
    console.error(`--framework must be one of: ${[...VALID_FRAMEWORKS].join(', ')}`)
    process.exit(2)
  }
  const framework = rawFramework as RuleFramework | undefined

  const rawCategory = typeof values.category === 'string' ? values.category.trim().toLowerCase() : undefined
  if (rawCategory !== undefined && !VALID_CATEGORIES.has(rawCategory as RuleCategory)) {
    console.error(`--category must be one of: ${[...VALID_CATEGORIES].join(', ')}`)
    process.exit(2)
  }
  const category = rawCategory as RuleCategory | undefined

  const rawFormat = typeof values.format === 'string' ? values.format : 'text'
  if (rawFormat !== 'text' && rawFormat !== 'json') {
    console.error('--format must be text or json')
    process.exit(2)
  }

  const rules = Object.values(RULE_REGISTRY)
    .filter(r => !framework || r.frameworks.includes(framework))
    .filter(r => !category || r.category === category)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(r => ({
      id: r.id,
      category: r.category,
      frameworks: r.frameworks,
      severity: r.severity,
      defaultEnabled: !r.defaultOff,
      description: r.description
    }))

  if (rawFormat === 'json') {
    process.stdout.write(`${JSON.stringify({ count: rules.length, rules }, null, 2)}\n`)
    return
  }

  const filterNote = [
    framework ? `framework=${framework}` : '',
    category ? `category=${category}` : ''
  ].filter(Boolean).join(', ')
  console.log(`\nTestpulse rules (${rules.length}${filterNote ? ` · ${filterNote}` : ''})\n`)
  for (const r of rules) {
    const optOut = r.defaultEnabled ? '' : ' [default-off]'
    console.log(`  ${r.id}  (${r.severity}, ${r.category}${optOut})`)
    console.log(`    ${r.description}`)
    console.log(`    frameworks: ${r.frameworks.join(', ')}`)
  }
  console.log()
}

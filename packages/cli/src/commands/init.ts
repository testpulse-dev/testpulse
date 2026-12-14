import { existsSync } from 'fs'
import { mkdir, readdir, readFile, writeFile } from 'fs/promises'
import path from 'path'
import { analyzeDirectory } from '../analyzer.js'
import { createBaselineFile, writeBaselineFile } from '../utils/baseline.js'
import { canonical, parseStrictArgs, reportRoot } from './shared.js'

const USAGE = `Usage: testpulse init [path] [options]

Auto-detects test directories (Playwright, Karate, Cucumber, Selenium) and OpenAPI specs,
creates .testpulse/config.json, optionally generates .testpulse/baseline.json, and prints
a ready-to-use GitHub Actions workflow block.

Options:
  --baseline   also generate an initial .testpulse/baseline.json for existing findings
  --force      overwrite an existing .testpulse/config.json`

const SKIPPED = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'playwright-report', 'test-results', '.testpulse'])
const OPENAPI_RE = /^(?:openapi|swagger)\.(?:ya?ml|json)$/i

export interface DetectedProject {
  testDirs: string[]
  primaryTestDir: string
  frameworks: string[]
  openapiFile: string | null
}

function topBucket(relPath: string): string {
  const norm = relPath.replace(/\\/g, '/')
  const parts = norm.split('/')
  if (parts.length === 1) return '.'
  if (parts[0] === 'src' && parts[1] === 'test') return 'src/test'
  if (parts[0] === 'packages' && parts.length >= 3) return `${parts[0]}/${parts[1]}`
  return parts[0]
}

export async function detectProjectLayout(rootDir: string): Promise<DetectedProject> {
  const entries = await readdir(rootDir, { recursive: true })
  const frameworks = new Set<string>()
  const dirCounts = new Map<string, number>()
  const openapiCandidates: string[] = []

  for (const raw of entries) {
    if (typeof raw !== 'string') continue
    const norm = raw.replace(/\\/g, '/')
    const parts = norm.split('/')
    if (parts.some(p => SKIPPED.has(p))) continue

    const base = parts[parts.length - 1]
    if (OPENAPI_RE.test(base)) {
      openapiCandidates.push(norm)
      continue
    }

    let matchedFramework: string | null = null
    if (norm.endsWith('.spec.ts') || norm.endsWith('.spec.tsx')) {
      matchedFramework = 'playwright'
    } else if (norm.endsWith('.feature')) {
      matchedFramework = 'karate/cucumber'
    } else if (/\.(?:e2e|pw|test)\.[cm]?[jt]sx?$/.test(norm)) {
      try {
        const text = await readFile(path.join(rootDir, raw), 'utf-8')
        if (/@playwright\/test/.test(text)) matchedFramework = 'playwright'
        else if (/@cucumber\/cucumber/.test(text)) matchedFramework = 'cucumber'
      } catch { /* ignore unreadable */ }
    } else if (norm.endsWith('.java')) {
      try {
        const text = await readFile(path.join(rootDir, raw), 'utf-8')
        if (/io\.cucumber\.java/.test(text)) matchedFramework = 'cucumber-java'
        else if (/org\.openqa\.selenium/.test(text)) matchedFramework = 'selenium-java'
      } catch { /* ignore unreadable */ }
    }

    if (matchedFramework) {
      frameworks.add(matchedFramework)
      const bucket = topBucket(norm)
      dirCounts.set(bucket, (dirCounts.get(bucket) ?? 0) + 1)
    }
  }

  const sortedDirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([d]) => d)

  // Prefer shortest / root-level OpenAPI spec first
  openapiCandidates.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))

  return {
    testDirs: sortedDirs,
    primaryTestDir: sortedDirs[0] ?? './e2e',
    frameworks: [...frameworks].sort(),
    openapiFile: openapiCandidates[0] ?? null
  }
}

export function renderWorkflowYaml(testDir: string, openapiFile: string | null): string {
  const lines = [
    'name: Testpulse',
    'on: [pull_request]',
    '',
    'permissions:',
    '  contents: read',
    '  pull-requests: write',
    '  security-events: write',
    '',
    'jobs:',
    '  testpulse:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    '      - uses: testpulse-dev/testpulse@v0.5.0',
    '        with:',
    `          path: ${testDir}`,
    '          changed-since: origin/main',
    '          upload-sarif: true'
  ]
  if (openapiFile) {
    lines.push(`          openapi: ${openapiFile}`)
    lines.push('          min-security-coverage: 60')
    lines.push('          fail-on-security-gap: critical')
  }
  return lines.join('\n')
}

export async function runInit(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    baseline: { type: 'boolean' },
    force: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  }, USAGE)

  if (values.help) {
    console.log(USAGE)
    return
  }

  const rootDir = canonical(path.resolve(process.cwd(), positionals[0] ?? '.'))
  const detected = await detectProjectLayout(rootDir)

  const configDir = path.join(rootDir, '.testpulse')
  const configPath = path.join(configDir, 'config.json')
  await mkdir(configDir, { recursive: true })

  let configStatus: 'created' | 'preserved' = 'preserved'
  if (!existsSync(configPath) || values.force === true) {
    const initialConfig = {
      rules: {},
      ignoreFiles: ['**/generated/**', '**/fixtures/**'],
      requireIgnoreReason: false
    }
    await writeFile(configPath, JSON.stringify(initialConfig, null, 2) + '\n', 'utf-8')
    configStatus = 'created'
  }

  console.log(`\nTestpulse init — ${rootDir}\n`)
  console.log(`  Detected frameworks:  ${detected.frameworks.length ? detected.frameworks.join(', ') : '(none detected yet)'}`)
  console.log(`  Detected test dirs:   ${detected.testDirs.length ? detected.testDirs.join(', ') : '(none — defaulting to ./e2e)'}`)
  console.log(`  Detected OpenAPI:     ${detected.openapiFile ?? '(none)'}`)
  console.log(`  Config file:          ${path.relative(process.cwd(), configPath) || '.testpulse/config.json'} (${configStatus})`)

  if (values.baseline === true) {
    const testTarget = path.resolve(rootDir, detected.primaryTestDir)
    if (existsSync(testTarget)) {
      const outcome = await analyzeDirectory(testTarget)
      const baseline = createBaselineFile(outcome.results, reportRoot(rootDir))
      const baselinePath = path.join(configDir, 'baseline.json')
      await writeBaselineFile(baselinePath, baseline)
      console.log(`  Baseline file:        ${path.relative(process.cwd(), baselinePath) || '.testpulse/baseline.json'} (${baseline.count} finding(s) recorded)`)
    } else {
      console.log(`  Baseline file:        skipped (${detected.primaryTestDir} does not exist yet)`)
    }
  }

  console.log('\nAdd this workflow to .github/workflows/testpulse.yml:\n')
  console.log(renderWorkflowYaml(detected.primaryTestDir, detected.openapiFile))
  console.log()
}

import { execFileSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { mkdir, readFile, writeFile } from 'fs/promises'
import path from 'path'
import { analyzeDirectory } from '../analyzer.js'
import { createBaselineFile, writeBaselineFile } from '../utils/baseline.js'
import { DEFAULT_SKIPPED_DIRS, walkFiles } from '../utils/walk.js'
import { canonical, parseStrictArgs, reportRoot } from './shared.js'

const CLI_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const USAGE = `Usage: testpulse init [path] [options]

Auto-detects test directories (Playwright, Cypress, Vitest/Jest, Karate, Cucumber, Selenium, REST Assured)
and OpenAPI specs, creates .testpulse/config.json, optionally generates .testpulse/baseline.json, and prints
a ready-to-use GitHub Actions workflow block.

Options:
  --baseline   also generate an initial .testpulse/baseline.json for existing findings
  --force      overwrite an existing .testpulse/config.json`

const SKIPPED = new Set([...DEFAULT_SKIPPED_DIRS, '.testpulse'])
const MAX_DETECT_FILE_BYTES = 2 * 1024 * 1024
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
  const walked = await walkFiles(rootDir, { skipDirs: SKIPPED, maxBytes: MAX_DETECT_FILE_BYTES })
  const frameworks = new Set<string>()
  const dirCounts = new Map<string, number>()
  const openapiCandidates: string[] = []

  for (const { absolutePath, relPath } of walked) {
    const norm = relPath.replace(/\\/g, '/')
    const parts = norm.split('/')

    const base = parts[parts.length - 1]
    if (OPENAPI_RE.test(base)) {
      openapiCandidates.push(norm)
      continue
    }

    const matchedFrameworks: string[] = []
    if (/\.cy\.[cm]?[jt]sx?$/i.test(norm)) {
      matchedFrameworks.push('cypress')
    } else if (norm.endsWith('.spec.ts') || norm.endsWith('.spec.tsx')) {
      try {
        const text = await readFile(absolutePath, 'utf-8')
        if (/\bcy\.(?:visit|get|request|intercept|contains)\s*\(|from\s+['"]cypress['"]/.test(text)) matchedFrameworks.push('cypress')
        else matchedFrameworks.push('playwright')
      } catch {
        matchedFrameworks.push('playwright')
      }
    } else if (norm.endsWith('.feature')) {
      matchedFrameworks.push('karate/cucumber')
    } else if (/\.(?:e2e|pw|test|api|int)\.[cm]?[jt]sx?$/.test(norm)) {
      try {
        const text = await readFile(absolutePath, 'utf-8')
        if (/@playwright\/test/.test(text)) matchedFrameworks.push('playwright')
        else if (/@cucumber\/cucumber/.test(text)) matchedFrameworks.push('cucumber')
        else if (/\bcy\.(?:visit|get|request|intercept|contains)\s*\(|from\s+['"]cypress['"]/.test(text)) matchedFrameworks.push('cypress')
        else if (/(?:from\s+|require\s*\(\s*)['"]vitest['"]/.test(text)) matchedFrameworks.push('vitest')
        else if (/(?:from\s+|require\s*\(\s*)['"]@jest\/globals['"]/.test(text)) matchedFrameworks.push('jest')
        else if (/(?:from\s+|require\s*\(\s*)['"]supertest['"]/.test(text)) matchedFrameworks.push('vitest/jest-api')
      } catch { /* ignore unreadable */ }
    } else if (norm.endsWith('.java')) {
      try {
        const text = await readFile(absolutePath, 'utf-8')
        if (/io\.cucumber\.java/.test(text)) matchedFrameworks.push('cucumber-java')
        if (/org\.openqa\.selenium/.test(text)) matchedFrameworks.push('selenium-java')
        if (/io\.restassured/.test(text)) matchedFrameworks.push('rest-assured')
      } catch { /* ignore unreadable */ }
    }

    if (matchedFrameworks.length > 0) {
      for (const fw of matchedFrameworks) frameworks.add(fw)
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

export function detectDefaultBranch(rootDir: string): string {
  try {
    const sym = execFileSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
      cwd: rootDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (sym) return sym.replace(/^origin\//, '')
  } catch { /* fall through */ }
  for (const candidate of ['main', 'master']) {
    try {
      execFileSync('git', ['rev-parse', '--verify', candidate], {
        cwd: rootDir,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore']
      })
      return candidate
    } catch { /* try next */ }
  }
  return 'main'
}

export function renderWorkflowYaml(testDir: string, openapiFile: string | null, defaultBranch = 'main'): string {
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
    '          persist-credentials: false',
    `      - uses: testpulse-dev/testpulse@v${CLI_VERSION}`,
    '        with:',
    `          path: ${testDir}`,
    `          changed-since: origin/${defaultBranch}`,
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
      const baselineRoot = outcome.config.configDir ? path.dirname(outcome.config.configDir) : reportRoot(rootDir)
      const baseline = createBaselineFile(outcome.results, baselineRoot)
      const baselinePath = path.join(configDir, 'baseline.json')
      await writeBaselineFile(baselinePath, baseline)
      console.log(`  Baseline file:        ${path.relative(process.cwd(), baselinePath) || '.testpulse/baseline.json'} (${baseline.count} finding(s) recorded)`)
    } else {
      console.log(`  Baseline file:        skipped (${detected.primaryTestDir} does not exist yet)`)
    }
  }

  console.log('\nAdd this workflow to .github/workflows/testpulse.yml:\n')
  console.log(renderWorkflowYaml(detected.primaryTestDir, detected.openapiFile, detectDefaultBranch(rootDir)))
  console.log()
}

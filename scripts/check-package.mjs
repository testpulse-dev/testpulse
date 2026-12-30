// Release gate for the npm package: packs packages/cli, inspects the tarball, installs it into an empty
// project and runs it. Catches the classes of mistake that only show up after `npm publish`
// (missing bin, stray files, broken install). Usage: pnpm --filter testpulse build && node scripts/check-package.mjs
import { execFileSync, spawnSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkgDir = path.join(root, 'packages', 'cli')
const failures = []
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failures.push(msg) }
// Resolve npm-cli.js so npm runs directly through node (shell: false on Windows — avoids cmd.exe escaping/spaces bugs).
function resolveNpmCli() {
  const nodeDir = path.dirname(process.execPath)
  for (const candidate of [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}
const npmCli = resolveNpmCli()
const sh = (cmd, args, opts = {}) => {
  if (cmd === 'npm' && npmCli) {
    return execFileSync(process.execPath, [npmCli, ...args], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], shell: false, ...opts })
  }
  return execFileSync(cmd, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], shell: false, ...opts })
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'tp-pack-'))
try {
  const src = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf-8'))
  const packed = JSON.parse(sh('npm', ['pack', '--json', '--pack-destination', tmp], { cwd: pkgDir }))[0]
  const files = packed.files.map(f => f.path)

  console.log(`\n${packed.name}@${packed.version}: ${files.length} files, ${(packed.size / 1024).toFixed(1)} kB packed\n`)
  for (const must of ['package.json', 'LICENSE', 'README.md', 'dist/index.js', 'dist/analyzer.js'])
    check(files.includes(must), `tarball contains ${must}`)
  const packedSet = new Set(files)
  const rootTypes = []
  for (const [subpath, target] of Object.entries(src.exports ?? {})) {
    if (subpath === './package.json') {
      const entry = typeof target === 'string' ? target : target?.default
      check(typeof entry === 'string' && packedSet.has(entry.replace(/^\.\//, '')), `exports[${subpath}] target is packed`)
      continue
    }
    const entry = typeof target === 'string' ? target : target?.default
    const typesTarget = target && typeof target === 'object' ? target.types : undefined
    check(typeof entry === 'string' && packedSet.has(entry.replace(/^\.\//, '')), `exports[${subpath}].default target ${entry} is packed`)
    check(typeof typesTarget === 'string' && packedSet.has(typesTarget.replace(/^\.\//, '')), `exports[${subpath}].types target ${typesTarget} is packed`)
    if (typeof typesTarget === 'string') rootTypes.push(typesTarget.replace(/^\.\//, ''))
  }
  const stray = files.filter(f => /\.map$|(^|\/)test\/|(^|\/)src\/|(^|\/)\.env|\.tgz$|corpus|labels|\.ts$(?<!\.d\.ts)|(^|\/)playground-engine\.js$/.test(f))
  check(stray.length === 0, `no maps, sources, fixtures or secrets in the tarball${stray.length ? ': ' + stray.slice(0, 5).join(', ') : ''}`)

  // Trace exact transitive .d.ts closure from exports.*.types and assert ZERO stray .d.ts and ZERO dangling type imports
  const dtsImportRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?['"](\.[^'"]+)['"]|import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g
  const reachableDts = new Set()
  const danglingDts = []
  const queue = [...new Set(rootTypes)]
  while (queue.length > 0) {
    const rel = queue.shift()
    if (reachableDts.has(rel)) continue
    reachableDts.add(rel)
    if (!packedSet.has(rel)) {
      danglingDts.push(`${rel} (missing from tarball)`)
      continue
    }
    const content = readFileSync(path.join(pkgDir, rel), 'utf-8')
    for (const m of content.matchAll(dtsImportRe)) {
      const spec = m[1] ?? m[2]
      const targetDts = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)).replace(/\.js$/, '.d.ts')
      if (!packedSet.has(targetDts)) {
        danglingDts.push(`${rel} -> ${spec} (expected ${targetDts})`)
      } else if (!reachableDts.has(targetDts)) {
        queue.push(targetDts)
      }
    }
  }
  const packedDts = files.filter(f => f.endsWith('.d.ts'))
  const strayDts = packedDts.filter(f => !reachableDts.has(f))
  check(
    packedDts.length > 0 && strayDts.length === 0,
    `only exact transitive exported .d.ts closure is packed (${packedDts.length} files)${strayDts.length ? '; stray: ' + strayDts.join(', ') : ''}`
  )
  check(
    danglingDts.length === 0,
    `no dangling relative imports inside packed .d.ts files${danglingDts.length ? ': ' + danglingDts.join(', ') : ''}`
  )
  check(packed.size < 200 * 1024, `packed size ${(packed.size / 1024).toFixed(0)} kB is under 200 kB`)

  const manifest = JSON.parse(sh('tar', ['-xOzf', path.join(tmp, packed.filename), 'package/package.json']))
  check(manifest.name === 'testpulse', 'package name is testpulse')
  check(manifest.version === src.version, `manifest version ${manifest.version} matches the source`)
  check(manifest.bin?.testpulse && files.includes(manifest.bin.testpulse.replace(/^\.\//, '')), 'bin.testpulse is present and points at a packed file')
  check(manifest.license === 'MIT', 'license is MIT')
  check(!!manifest.engines?.node, 'engines.node is declared')
  check(!!manifest.homepage && !!manifest.repository, 'homepage and repository are set')
  check(!manifest.scripts?.postinstall && !manifest.scripts?.preinstall && !manifest.scripts?.install, 'no install scripts')
  check(Object.keys(manifest.dependencies ?? {}).every(d => !d.startsWith('@testpulse/')), 'no unpublished workspace dependencies')

  // install into an empty project exactly like a user would
  const proj = path.join(tmp, 'proj')
  mkdirSync(proj)
  writeFileSync(path.join(proj, 'package.json'), '{"name":"consumer","private":true,"type":"module"}')
  sh('npm', ['install', '--no-audit', '--no-fund', path.join(tmp, packed.filename)], { cwd: proj })

  // Verify real downstream TypeScript consumer resolution & strict typechecking across all 6 subpath exports
  const consumerTs = path.join(proj, 'consumer.ts')
  writeFileSync(
    consumerTs,
    [
      "import { analyzeDirectory as analyzeRoot, type AnalyzeOptions, type AnalyzeOutcome } from 'testpulse'",
      "import { analyzeDirectory, RELATIVE_IMPORT_RE } from 'testpulse/analyzer'",
      "import { scanCodebase, summarizeForPrompt, type CodebaseFile } from 'testpulse/codebase'",
      "import { findJunitFiles, loadJunitResults, parseJunitFile, type ScenarioResult } from 'testpulse/junit'",
      "import { computeScore, MIN_TESTS, SCORE_VERSION, type Grade, type ScoreInput, type ScoreResult } from 'testpulse/scoring'",
      "import { PROVIDER_SECRET_PATTERNS, REDACTED, redactSecrets } from 'testpulse/utils/redact'",
      '',
      'export async function checkConsumerTypes(dir: string): Promise<{',
      '  rootOutcome: AnalyzeOutcome',
      '  outcome: AnalyzeOutcome',
      '  files: CodebaseFile[]',
      '  summary: string',
      '  junitFiles: string[]',
      '  junitOne: ScenarioResult[]',
      '  junitAll: { files: string[]; results: ScenarioResult[] }',
      '  score: ScoreResult',
      '  grade: Grade',
      '  redacted: string',
      '  meta: { re: RegExp; minTests: number; version: number; placeholder: string; patterns: number }',
      '}> {',
      '  const opts: AnalyzeOptions = { skipIgnores: true }',
      '  const rootOutcome = await analyzeRoot(dir, opts)',
      '  const outcome = await analyzeDirectory(dir, opts)',
      '  const files = await scanCodebase(dir)',
      '  const summary = summarizeForPrompt(files, 1000)',
      "  const junitFiles = await findJunitFiles(dir, '*.xml')",
      "  const junitOne = await parseJunitFile('report.xml')",
      "  const junitAll = await loadJunitResults(dir, '*.xml')",
      '  const input: ScoreInput = { tests: 10, files: 1, cleanFiles: 1, critical: 0, warning: 0, info: 0 }',
      '  const score = computeScore(input)',
      '  const grade: Grade = score.grade',
      "  const redacted = redactSecrets('password=secret123')",
      '  return {',
      '    rootOutcome, outcome, files, summary, junitFiles, junitOne, junitAll, score, grade, redacted,',
      '    meta: { re: RELATIVE_IMPORT_RE, minTests: MIN_TESTS, version: SCORE_VERSION, placeholder: REDACTED, patterns: PROVIDER_SECRET_PATTERNS.length }',
      '  }',
      '}',
      ''
    ].join('\n')
  )
  const tscScript = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')
  const tscBin = existsSync(tscScript)
    ? { cmd: process.execPath, prefix: [tscScript] }
    : { cmd: path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc'), prefix: [] }
  const tscRes = spawnSync(
    tscBin.cmd,
    [
      ...tscBin.prefix,
      '--noEmit',
      '--module', 'NodeNext',
      '--moduleResolution', 'NodeNext',
      '--target', 'ES2022',
      '--strict',
      '--skipLibCheck', 'false',
      consumerTs
    ],
    { cwd: proj, encoding: 'utf-8', shell: false }
  )
  const tscDiag = [tscRes.stdout, tscRes.stderr].filter(Boolean).join('\n').trim()
  check(
    tscRes.status === 0,
    `downstream strict TypeScript consumer compiles against all 6 subpath exports${tscRes.status !== 0 && tscDiag ? `: ${tscDiag}` : ''}`
  )
  const binPath = path.join(proj, 'node_modules', '.bin', process.platform === 'win32' ? 'testpulse.cmd' : 'testpulse')
  check(existsSync(binPath), 'npm created the testpulse executable')
  const entryPath = path.join(proj, 'node_modules', 'testpulse', 'dist', 'index.js')
  const entry = readFileSync(entryPath, 'utf-8')
  check(entry.startsWith('#!/usr/bin/env node'), 'entry point has a node shebang')

  // Run via node directly (shell: false on Windows — safe even when TMPDIR contains spaces or special chars)
  const v = spawnSync(process.execPath, [entryPath, '--version'], { cwd: proj, encoding: 'utf-8', shell: false })
  check(v.status === 0 && v.stdout.trim() === src.version, `installed binary reports version ${src.version}`)

  mkdirSync(path.join(proj, 'e2e'))
  writeFileSync(path.join(proj, 'e2e', 'a.spec.ts'), "import { test } from '@playwright/test'\ntest('does nothing useful', async () => {})\n")
  const a = spawnSync(process.execPath, [entryPath, 'e2e'], { cwd: proj, encoding: 'utf-8', shell: false })
  check(a.status === 1 && /no-assertion/.test(a.stdout), 'installed binary analyses a file and exits 1 on a critical issue')
  const j = spawnSync(process.execPath, [entryPath, 'e2e', '--format', 'json', '--no-exit'], { cwd: proj, encoding: 'utf-8', shell: false })
  let parsed = null; try { parsed = JSON.parse(j.stdout) } catch { /* reported below */ }
  check(parsed && parsed.files?.length === 1, 'installed binary emits valid JSON')
  const docx = spawnSync(process.execPath, ['-e', "import('mammoth').then(()=>process.exit(0),()=>process.exit(1))"], { cwd: path.join(proj, 'node_modules', 'testpulse') })
  check(Boolean(manifest.dependencies?.typescript), 'typescript is declared in dependencies')
  check(Boolean(manifest.optionalDependencies?.mammoth) && !manifest.dependencies?.mammoth, 'mammoth is declared in optionalDependencies')
  check(docx.status === 0, 'optional dependency resolves when installed (mammoth)')

  const sarif = spawnSync(process.execPath, [entryPath, 'e2e', '--format', 'sarif', '--no-exit'], { cwd: proj, encoding: 'utf-8', shell: false })
  let sarifDoc = null; try { sarifDoc = JSON.parse(sarif.stdout) } catch { /* reported below */ }
  check(
    sarif.status === 0 && sarifDoc?.version === '2.1.0' && sarifDoc.runs?.[0]?.results?.length >= 1 && Boolean(sarifDoc.runs[0].results[0].locations?.[0]?.physicalLocation?.artifactLocation?.uri),
    'installed binary emits valid SARIF 2.1.0 with non-empty URIs'
  )

  writeFileSync(path.join(proj, 'openapi.yaml'), 'openapi: 3.0.3\npaths:\n  /health:\n    get:\n      responses:\n        "200": {}\n')
  const sec = spawnSync(process.execPath, [entryPath, 'security-coverage', 'e2e', '--openapi', 'openapi.yaml', '--format', 'json'], { cwd: proj, encoding: 'utf-8', shell: false })
  let secDoc = null; try { secDoc = JSON.parse(sec.stdout) } catch { /* reported below */ }
  check(sec.status === 0 && typeof secDoc?.coveragePct === 'number', 'installed binary runs security-coverage')

  const mcpInit = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'check-package', version: '0.0.1' } }
  }) + '\n'
  const mcp = spawnSync(process.execPath, [entryPath, 'mcp', '--root', proj], { cwd: proj, input: mcpInit, encoding: 'utf-8', shell: false, timeout: 15_000 })
  let mcpDoc = null; try { mcpDoc = JSON.parse((mcp.stdout || '').trim().split(/\r?\n/)[0] || '') } catch { /* reported below */ }
  check(mcp.status === 0 && mcpDoc?.result?.serverInfo?.name === 'testpulse', 'installed binary answers MCP initialize')

  const initProj = path.join(tmp, 'init-proj')
  mkdirSync(path.join(initProj, 'e2e'), { recursive: true })
  writeFileSync(path.join(initProj, 'e2e', 'smoke.spec.ts'), "import { test } from '@playwright/test'\ntest('smoke', async () => {})\n")
  const initRes = spawnSync(process.execPath, [entryPath, 'init'], { cwd: initProj, encoding: 'utf-8', shell: false })
  check(
    initRes.status === 0 && existsSync(path.join(initProj, '.testpulse', 'config.json')) && initRes.stdout.includes('persist-credentials: false') && initRes.stdout.includes(`testpulse-dev/testpulse@v${src.version}`),
    'installed binary runs init and emits hardened workflow snippet'
  )
} catch (e) {
  failures.push(`script error: ${e.message}`)
  console.error(e.stderr?.toString() || e)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll package checks passed')
process.exit(failures.length ? 1 : 0)

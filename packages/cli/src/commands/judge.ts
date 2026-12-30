import { readFile } from 'fs/promises'
import path from 'path'
import { analyzeDirectory } from '../analyzer.js'
import { resolveJudgeConfig, type ResolvedJudgeConfig } from '../judge/client.js'
import { defaultCacheDir, judgeFile, type JudgedFile } from '../judge/index.js'
import { oneLine } from '../utils/text.js'
import { changedSinceFilter, parseStrictArgs, reportRoot, resolveDefaultTargetPath } from './shared.js'

export const JUDGEABLE = /\.(?:spec|test|cy|e2e|pw|api|int)\.[cm]?[tj]sx?$|\.feature$/i

const JUDGE_USAGE = `Usage: testpulse judge [path] [options]

Options:
  --changed-since <ref>  only judge files changed vs a git ref
  --max-files <N>        maximum files to judge (default: 10)
  --min-score <1-5>      exit 1 if any test scores below N
  --format <text|json>   output format (default: text)
  --no-cache             bypass the local judge cache

Environment:
  TESTPULSE_JUDGE_PROVIDER  anthropic (default) | openai
  ANTHROPIC_API_KEY / OPENAI_API_KEY / TESTPULSE_JUDGE_API_KEY
  TESTPULSE_JUDGE_MODEL     override default model
  TESTPULSE_JUDGE_BASE_URL  custom API base URL (OpenAI, Gemini OpenAI-compat, Ollama)`

const EVAL_USAGE = 'Usage: testpulse judge-eval <labels.json> [tests-dir]  (labels: [{ "file": "rel/path", "name": "test name", "score": 1-5 }])'

function judgeSetup(label: string): ResolvedJudgeConfig {
  const resolved = resolveJudgeConfig(process.env)
  if ('error' in resolved) {
    console.error(`${label}: ${resolved.error}`)
    process.exit(2)
  }
  return resolved
}

export async function runJudge(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    'changed-since': { type: 'string' },
    'max-files': { type: 'string' },
    'min-score': { type: 'string' },
    format: { type: 'string' },
    'no-cache': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  }, JUDGE_USAGE)

  if (values.help) {
    console.log(JUDGE_USAGE)
    return
  }

  const changedSince = typeof values['changed-since'] === 'string' ? values['changed-since'] : undefined
  const maxFiles = typeof values['max-files'] === 'string' ? Number(values['max-files']) : 10
  const minScore = typeof values['min-score'] === 'string' ? Number(values['min-score']) : undefined
  const rawFormat = typeof values.format === 'string' ? values.format : 'text'
  if (rawFormat !== 'text' && rawFormat !== 'json') {
    console.error('--format must be text or json')
    process.exit(2)
  }
  const format: 'text' | 'json' = rawFormat
  const useCache = values['no-cache'] !== true

  if (!Number.isInteger(maxFiles) || maxFiles < 1) { console.error('--max-files must be a positive integer'); process.exit(2) }
  if (minScore !== undefined && !(minScore >= 1 && minScore <= 5)) { console.error('--min-score must be 1-5'); process.exit(2) }

  const dir = path.resolve(process.cwd(), positionals[0] ?? resolveDefaultTargetPath())
  const cfg = judgeSetup('judge')
  const log = format === 'json' ? console.error : console.log

  const outcome = await analyzeDirectory(dir, { skipIgnores: false })
  let candidates = outcome.results.filter(r => JUDGEABLE.test(r.file))
  if (changedSince) {
    const isChanged = changedSinceFilter(changedSince, dir)
    candidates = candidates.filter(r => isChanged(r.file))
  }
  const skipped = Math.max(0, candidates.length - maxFiles)
  candidates = candidates.slice(0, maxFiles)

  log(`\nTestpulse judge — ${candidates.length} file(s), provider ${cfg.provider}, model ${cfg.model}${skipped ? ` (${skipped} more skipped by --max-files)` : ''}\n`)

  const cacheDir = useCache ? defaultCacheDir() : undefined
  const rootDir = reportRoot(dir)
  const judged: JudgedFile[] = []
  let judgeFailures = 0
  for (const c of candidates) {
    if (c.parseError) {
      judgeFailures++
      console.error(`  ✗ ${oneLine(path.relative(dir, c.file))}: ${oneLine(c.parseError)}`)
      continue
    }
    try {
      const j = await judgeFile(c.file, c.issues, { ...cfg, cacheDir, rootDir })
      if (j) {
        if (j.evaluations.length === 0) {
          judgeFailures++
          console.error(`  ✗ ${oneLine(path.relative(dir, c.file))}: judge returned 0 evaluations`)
        } else {
          judged.push(j)
        }
      }
    } catch (err) {
      judgeFailures++
      console.error(`  ✗ ${oneLine(path.relative(dir, c.file))}: ${oneLine(err instanceof Error ? err.message : String(err))}`)
    }
  }

  const all = judged.flatMap(j => j.evaluations.map(e => ({ file: path.relative(dir, j.file), ...e })))
  const avg = all.length ? all.reduce((a, e) => a + e.score, 0) / all.length : 0
  const weak = all.filter(e => e.score <= 2)

  if (format === 'json') {
    process.stdout.write(JSON.stringify({ averageScore: avg, evaluations: all }, null, 2) + '\n')
  } else {
    for (const j of judged) {
      console.log(`  ${oneLine(path.relative(dir, j.file))}${j.cached ? '  (cached)' : ''}`)
      for (const e of j.evaluations) {
        const icon = e.score <= 2 ? '✗' : e.score === 3 ? '⚠' : '✓'
        console.log(`    ${icon} ${e.score}/5 line ${e.line}: ${oneLine(e.test_name)}`)
        console.log(`        ${oneLine(e.reasoning)}`)
        for (const m of e.missing_cases) console.log(`        · missing: ${oneLine(m)}`)
        // every line of the snippet is prefixed, so none of it can be read as a CI command
        if (e.score <= 2 && e.suggested_test) console.log(e.suggested_test.split(/\r?\n|\r/).map(l => `        → ${oneLine(l)}`).join('\n'))
      }
      console.log()
    }
    console.log(`Judge average: ${avg.toFixed(2)}/5 over ${all.length} test(s) · ${weak.length} weak (<=2)\n`)
  }
  // A gate must not pass because the judge could not run: any failed file is a tool error (exit 2), not a clean result.
  if (judgeFailures > 0) { console.error(`judge: ${judgeFailures} file(s) could not be judged`); process.exitCode = 2 }
  else if (minScore !== undefined && all.some(e => e.score < minScore)) process.exitCode = 1
}

export async function runJudgeEval(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    help: { type: 'boolean', short: 'h' }
  }, EVAL_USAGE)

  if (values.help) {
    console.log(EVAL_USAGE)
    return
  }

  const [labelsPath, dirArg] = positionals
  if (!labelsPath) { console.error(EVAL_USAGE); process.exit(2) }
  const dir = path.resolve(process.cwd(), dirArg ?? '.')
  const labels = JSON.parse(await readFile(labelsPath, 'utf-8')) as Array<{ file: string; name: string; score: number }>
  const cfg = judgeSetup('judge-eval')
  const cacheDir = defaultCacheDir()
  const rootDir = reportRoot(dir)

  const byFile = new Map<string, typeof labels>()
  for (const l of labels) byFile.set(l.file, [...(byFile.get(l.file) ?? []), l])

  let n = 0, exact = 0, within1 = 0, absErr = 0, missing = 0
  const confusion = new Map<string, number>()
  for (const [file, ls] of byFile) {
    const j = await judgeFile(path.resolve(dir, file), [], { ...cfg, cacheDir, rootDir })
    for (const l of ls) {
      const e = j?.evaluations.find(x => x.test_name === l.name)
      if (!e) { missing++; continue }
      n++
      const d = Math.abs(e.score - l.score)
      if (d === 0) exact++
      if (d <= 1) within1++
      absErr += d
      confusion.set(`${l.score}->${e.score}`, (confusion.get(`${l.score}->${e.score}`) ?? 0) + 1)
    }
  }
  console.log(`\nJudge agreement vs human labels (${n} compared, ${missing} unmatched)`)
  if (n > 0) {
    console.log(`  exact:    ${(100 * exact / n).toFixed(0)}%`)
    console.log(`  within 1: ${(100 * within1 / n).toFixed(0)}%`)
    console.log(`  MAE:      ${(absErr / n).toFixed(2)}`)
    console.log(`  human->judge: ${[...confusion.entries()].sort().map(([k, v]) => `${k}×${v}`).join('  ')}\n`)
  }
}

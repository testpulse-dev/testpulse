#!/usr/bin/env node
// Entry point of the Testpulse GitHub Action. Installs the published CLI from npm, analyses the repository
// in a single CLI invocation, optionally runs OpenAPI security-coverage, writes outputs and a step summary,
// comments on the pull request and decides the exit status.
// All inputs arrive through TP_* environment variables (never interpolated into a shell), so a branch name or path
// cannot run commands. Dependencies are injectable so the logic is unit-tested without a runner (action/run.test.mjs).
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MARKER = '<!-- testpulse-report -->'
const bool = (v, d) => (v === undefined || v === '' ? d : String(v).toLowerCase() === 'true')

/** GitHub rejects comment bodies longer than 65,536 chars; keep a safety margin. */
const MAX_COMMENT_CHARS = 65_000
const MAX_OUTPUT_CHARS = 60_000
const TRUNC_SUFFIX = '\n… output truncated'
const FETCH_TIMEOUT_MS = 15_000
const CLI_SUBCOMMANDS = new Set([
  'ai-coverage', 'audit-mcp', 'baseline', 'init', 'judge', 'judge-eval', 'mcp', 'rules', 'security-coverage',
  'ingest-openapi', 'ingest-docs', 'scan-codebase'
])

/**
 * Strict allowlist of non-secret environment variables passed to npm install and the CLI.
 * Prevents workflow secrets (GITHUB_TOKEN, AWS_*, ANTHROPIC_API_KEY, NPM_TOKEN, etc.) from leaking into child processes.
 */
const SAFE_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR',
  'TMPDIR', 'TEMP', 'TMP',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'HOMEDRIVE', 'HOMEPATH',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'CI', 'GITHUB_ACTIONS', 'GITHUB_WORKSPACE', 'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_REF_NAME', 'GITHUB_REPOSITORY',
  'RUNNER_OS', 'RUNNER_ARCH', 'RUNNER_TEMP', 'RUNNER_TOOL_CACHE'
])

export function withoutSecrets(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => SAFE_ENV_KEYS.has(k.toUpperCase()))
  )
}

/** Escape `%`, `\r`, `\n` so messages in `::error::` / `::warning::` cannot inject extra workflow commands. */
export function escapeWorkflowCommand(msg) {
  return String(msg).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

/** Analyzer output quotes the code under test, so the runner must not interpret `::commands` found in it. */
function printUntrusted(out, text) {
  const resume = randomUUID()
  out(`::stop-commands::${resume}`)
  out(text)
  out(`::${resume}::`)
}

/** A code block that nothing inside it can close: its fence is longer than any run of backticks in the text. */
export function codeBlock(text, maxChars = MAX_OUTPUT_CHARS) {
  const limit = Math.min(MAX_OUTPUT_CHARS, Math.max(0, maxChars))
  let clipped = text.length > limit
    ? `${text.slice(0, Math.max(0, limit - TRUNC_SUFFIX.length))}${TRUNC_SUFFIX}`
    : text
  let longest = Math.max(0, ...(clipped.match(/`+/g) ?? []).map(m => m.length))
  let fenceLen = Math.max(3, longest + 1)
  const overhead = () => 2 * fenceLen + 2
  while (clipped.length > 0 && clipped.length + overhead() > limit) {
    const target = Math.max(0, limit - overhead() - TRUNC_SUFFIX.length)
    const next = `${text.slice(0, target)}${TRUNC_SUFFIX}`
    if (next.length >= clipped.length) {
      clipped = ''
      fenceLen = 3
      break
    }
    clipped = next
    longest = Math.max(0, ...(clipped.match(/`+/g) ?? []).map(m => m.length))
    fenceLen = Math.max(3, longest + 1)
  }
  const fence = '`'.repeat(fenceLen)
  return [fence, clipped, fence]
}

function escapeMdCell(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').replace(/`/g, "'")
}

export function renderSecurityCoverageMarkdown(report) {
  const mark = (applicable, ok) => (!applicable ? '·' : ok ? '✓' : '✗')
  const lines = [
    `### Security coverage: ${report.coveragePct}% (${report.satisfiedChecks}/${report.applicableChecks} applicable checks)`,
    ''
  ]
  const parseErrors = Array.isArray(report.parseErrors) ? report.parseErrors : []
  if (parseErrors.length > 0) {
    lines.push(`⚠️ **${parseErrors.length}** test file(s) failed to parse during security-coverage analysis; coverage results may be incomplete.`)
    lines.push('')
  }
  if (Array.isArray(report.rows) && report.rows.length > 0) {
    lines.push('| ENDPOINT | AUTH | 401 | 403 | BOLA | INPUT |')
    lines.push('| --- | :---: | :---: | :---: | :---: | :---: |')
    for (const r of report.rows.slice(0, 100)) {
      const label = escapeMdCell(`${r.verb} ${r.path}`)
      lines.push(
        `| \`${label}\` | ${r.secured ? '🔒' : '—'} | ${mark(r.applicable?.unauth, r.covered?.unauth)} | ${mark(r.applicable?.forbidden, r.covered?.forbidden)} | ${mark(r.applicable?.['cross-user'], r.covered?.['cross-user'])} | ${mark(r.applicable?.['invalid-input'], r.covered?.['invalid-input'])} |`
      )
    }
    if (report.rows.length > 100) {
      lines.push(`| _… ${report.rows.length - 100} more endpoint(s) omitted_ | | | | | |`)
    }
    lines.push('')
  }
  const gaps = Array.isArray(report.gaps) ? report.gaps : []
  if (gaps.length > 0) {
    const crit = gaps.filter(g => g.severity === 'critical').length
    const warn = gaps.filter(g => g.severity === 'warning').length
    const info = gaps.filter(g => g.severity === 'info').length
    lines.push(`**${gaps.length}** gap(s) (${crit} critical, ${warn} warning, ${info} info)`)
    lines.push('')
  }
  return lines.join('\n')
}

function mergeSarifFiles(primaryPath, secondaryPath) {
  try {
    const a = JSON.parse(readFileSync(primaryPath, 'utf-8'))
    const b = JSON.parse(readFileSync(secondaryPath, 'utf-8'))
    if (Array.isArray(a.runs) && Array.isArray(b.runs)) {
      a.runs = [...a.runs, ...b.runs]
      writeFileSync(primaryPath, JSON.stringify(a, null, 2))
      return true
    }
  } catch { /* fall through */ }
  return false
}

export function parseInputs(env) {
  const failOnSecurityGap = (env.TP_FAIL_ON_SECURITY_GAP || 'none').toLowerCase()
  const i = {
    path: env.TP_PATH || '.',
    failOnCritical: bool(env.TP_FAIL_ON_CRITICAL, true),
    minScore: env.TP_MIN_SCORE === undefined || env.TP_MIN_SCORE === '' ? 0 : Number(env.TP_MIN_SCORE),
    commentOnPr: bool(env.TP_COMMENT_ON_PR, true),
    changedSince: env.TP_CHANGED_SINCE || '',
    uploadSarif: bool(env.TP_UPLOAD_SARIF, false),
    junit: env.TP_JUNIT || '',
    openapi: env.TP_OPENAPI || '',
    minSecurityCoverage: env.TP_MIN_SECURITY_COVERAGE === undefined || env.TP_MIN_SECURITY_COVERAGE === '' ? 0 : Number(env.TP_MIN_SECURITY_COVERAGE),
    failOnSecurityGap,
    apiUrl: env.TP_API_URL || '',
    project: env.TP_PROJECT || '',
    version: env.TP_VERSION || '0.6.2',
    localCli: env.TP_LOCAL_CLI || ''
  }
  if (i.path.startsWith('-')) throw new Error('path must not start with "-"')
  if (CLI_SUBCOMMANDS.has(i.path)) throw new Error(`path "${i.path}" collides with a CLI subcommand; prefix it with "./${i.path}"`)
  if (i.openapi?.startsWith('-')) throw new Error('openapi must not start with "-"')
  if (i.junit?.startsWith('-')) throw new Error('junit must not start with "-"')
  if (i.project?.startsWith('-')) throw new Error('project must not start with "-"')
  if (!Number.isInteger(i.minScore) || i.minScore < 0 || i.minScore > 100) throw new Error('min-score must be an integer between 0 and 100')
  if (!Number.isInteger(i.minSecurityCoverage) || i.minSecurityCoverage < 0 || i.minSecurityCoverage > 100) throw new Error('min-security-coverage must be an integer between 0 and 100')
  if (!['critical', 'warning', 'none'].includes(i.failOnSecurityGap)) throw new Error('fail-on-security-gap must be critical, warning, or none')
  if (!/^[A-Za-z0-9.~^*_-]+$/.test(i.version)) throw new Error('testpulse-version must be a semver version, range, or dist-tag such as 0.6.2, ^0.6 or latest')
  if (i.changedSince && !/^(?!-)[A-Za-z0-9_./~^@-]+$/.test(i.changedSince)) throw new Error('changed-since must be a plain git ref')
  if ((i.apiUrl && !i.project) || (!i.apiUrl && i.project)) throw new Error('api-url and project must be set together')
  if (i.apiUrl) {
    let parsed
    try { parsed = new URL(i.apiUrl) } catch { throw new Error('api-url must be a valid https URL') }
    if (parsed.protocol !== 'https:') throw new Error('api-url must be an https URL')
    if (!env.TP_TOKEN) throw new Error('token is required when api-url is set')
  }
  return i
}

/** Resolve npm-cli.js so npm runs directly through node with `shell: false` (safe for `^` in semver and spaces in TMPDIR on Windows). */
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

const defaultRun = (cmd, args, opts = {}) => {
  let execCmd = cmd
  let execArgs = args
  if (cmd === 'npm') {
    const npmCli = resolveNpmCli()
    if (npmCli) {
      execCmd = process.execPath
      execArgs = [npmCli, ...args]
    }
  }
  const r = spawnSync(execCmd, execArgs, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, shell: false, ...opts })
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function cleanupTmp(tmp, sarifFile, keepSarif) {
  try {
    const resolvedTmp = path.resolve(tmp)
    const resolvedSarif = keepSarif && sarifFile ? path.resolve(sarifFile) : null
    if (resolvedSarif?.startsWith(`${resolvedTmp}${path.sep}`) && existsSync(resolvedSarif)) {
      for (const entry of readdirSync(tmp)) {
        const full = path.resolve(tmp, entry)
        if (full !== resolvedSarif) rmSync(full, { recursive: true, force: true })
      }
      return
    }
    rmSync(tmp, { recursive: true, force: true })
  } catch { /* best-effort cleanup */ }
}

function buildSummary({ score, critical, total, securitySection, stdout }) {
  const header = [
    `## Testpulse: quality score ${score}/100`, '',
    `**${critical}** critical issue(s), **${total}** issue(s) in total`, ''
  ].join('\n')
  const detailsOpen = '<details><summary>Full output</summary>\n\n'
  const detailsClose = '\n\n</details>\n'
  const markerOverhead = MARKER.length + 1
  const secTrunc = '\n… security coverage section truncated\n'

  let sec = securitySection
  const maxSec = Math.max(0, MAX_COMMENT_CHARS - markerOverhead - header.length - 2)
  if (sec.length > maxSec) {
    sec = `${sec.slice(0, Math.max(0, maxSec - secTrunc.length))}${secTrunc}`
  }

  const prefix = `${header}\n${sec ? `${sec}\n` : ''}`
  const remaining = MAX_COMMENT_CHARS - markerOverhead - prefix.length - detailsOpen.length - detailsClose.length
  if (remaining < 24) {
    return prefix
  }
  return `${prefix}${detailsOpen}${codeBlock(stdout.trim(), remaining).join('\n')}${detailsClose}`
}

export async function main(env = process.env, deps = {}) {
  const run = deps.run ?? defaultRun
  const fetchFn = deps.fetch ?? globalThis.fetch
  const out = deps.out ?? ((line) => console.log(line))
  const write = deps.write ?? ((file, text) => appendFileSync(file, text))
  const state = { exitCode: 0, outputs: {} }
  const fail = (msg) => { out(`::error::${escapeWorkflowCommand(msg)}`); state.exitCode = 1 }
  const warn = (msg) => { out(`::warning::${escapeWorkflowCommand(msg)}`) }

  let inp
  try { inp = parseInputs(env) } catch (e) { fail(e.message); return state }

  const ownTmp = !deps.tmp
  const tmp = deps.tmp ?? mkdtempSync(path.join(os.tmpdir(), 'testpulse-'))
  try {
    const safeEnv = withoutSecrets(env)
    let cli
    if (inp.localCli) {
      cli = inp.localCli
    } else {
      // no install scripts, no ambient .npmrc/registry override, and no tokens: nothing in the dependency tree needs any of them
      const install = run(
        'npm',
        [
          'install',
          '--prefix', tmp,
          '--registry=https://registry.npmjs.org',
          `--userconfig=${os.devNull}`,
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--loglevel=error',
          `testpulse@${inp.version}`
        ],
        { env: safeEnv }
      )
      if (install.code !== 0) { fail(`could not install testpulse@${inp.version}: ${install.stderr.trim().split('\n').slice(-3).join(' ')}`); return state }
      cli = path.join(tmp, 'node_modules', 'testpulse', 'dist', 'index.js')
    }
    const node = process.execPath

    const common = [inp.path, ...(inp.changedSince ? ['--changed-since', inp.changedSince] : []), ...(inp.junit ? ['--junit', inp.junit] : [])]
    const pushArgs = inp.apiUrl ? ['--push', inp.apiUrl, '--project', inp.project] : []
    const cliEnv = { ...safeEnv, ...(inp.apiUrl && env.TP_TOKEN ? { TESTPULSE_TOKEN: env.TP_TOKEN } : {}) }

    // Single CLI invocation emits text on stdout, JSON to jsonFile, and SARIF to sarifFile when requested.
    const jsonFile = path.join(tmp, 'result.json')
    const sarifFile = path.join(tmp, 'testpulse.sarif') // never write into the user's workspace
    const mainArgs = [
      cli,
      ...common,
      ...pushArgs,
      '--json-output', jsonFile,
      ...(inp.uploadSarif ? ['--sarif-output', sarifFile] : []),
      '--no-exit'
    ]

    const text = run(node, mainArgs, { env: cliEnv })
    printUntrusted(out, text.stderr ? `${text.stdout}\n${text.stderr}` : text.stdout)
    if (text.code !== 0) { fail(`testpulse exited with ${text.code}`); return state }

    let report
    try { report = JSON.parse(readFileSync(jsonFile, 'utf-8')) } catch { fail('could not read the analysis result'); return state }
    const score = report.score
    const critical = report.files.reduce((n, f) => n + f.issues.filter(i => i.severity === 'critical').length, 0)
    const total = report.files.reduce((n, f) => n + f.issues.length, 0)
    state.outputs = { score: String(score), critical: String(critical) }

    if (inp.uploadSarif) {
      if (existsSync(sarifFile)) state.outputs['sarif-file'] = sarifFile
      else warn('could not produce the SARIF report')
    }

    let securitySection = ''
    let secReport = null
    if (inp.openapi) {
      const secJsonFile = path.join(tmp, 'security-coverage.json')
      const secSarifFile = path.join(tmp, 'security-coverage.sarif')
      const secArgs = [
        cli,
        'security-coverage',
        inp.path,
        '--openapi', inp.openapi,
        ...(inp.changedSince ? ['--openapi-base', inp.changedSince] : []),
        '--format', 'json',
        '--output', secJsonFile,
        ...(inp.uploadSarif ? ['--sarif-output', secSarifFile] : [])
      ]
      const secRun = run(node, secArgs, { env: safeEnv })
      if (secRun.code !== 0) {
        const diag = [secRun.stdout, secRun.stderr].filter(Boolean).join('\n')
        if (diag) printUntrusted(out, diag)
        const msg = `testpulse security-coverage exited with ${secRun.code}`
        fail(msg)
        securitySection = `\n### Security coverage\n\nError: ${msg}\n`
      } else {
        try {
          secReport = JSON.parse(readFileSync(secJsonFile, 'utf-8'))
        } catch {
          const msg = 'could not read the security-coverage result'
          fail(msg)
          securitySection = `\n### Security coverage\n\nError: ${msg}\n`
        }
      }
      if (secReport) {
        state.outputs['security-coverage'] = String(secReport.coveragePct)
        state.outputs['security-gaps'] = String(Array.isArray(secReport.gaps) ? secReport.gaps.length : 0)
        securitySection = `\n${renderSecurityCoverageMarkdown(secReport)}`

        if (inp.uploadSarif && existsSync(secSarifFile)) {
          if (state.outputs['sarif-file']) {
            if (!mergeSarifFiles(state.outputs['sarif-file'], secSarifFile)) {
              warn('could not merge security-coverage SARIF into the main SARIF report')
            }
          } else {
            state.outputs['sarif-file'] = secSarifFile
          }
        }
      }
    }

    const summary = buildSummary({ score, critical, total, securitySection, stdout: text.stdout })
    if (env.GITHUB_STEP_SUMMARY) write(env.GITHUB_STEP_SUMMARY, summary)
    if (env.GITHUB_OUTPUT) write(env.GITHUB_OUTPUT, Object.entries(state.outputs).map(([k, v]) => `${k}=${v}\n`).join(''))

    if (inp.commentOnPr && env.GITHUB_EVENT_NAME === 'pull_request' && env.GITHUB_TOKEN && env.GITHUB_REPOSITORY) {
      try {
        const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf-8')).pull_request?.number
        if (pr) {
          await upsertComment({
            fetchFn,
            apiBase: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, ''),
            repo: env.GITHUB_REPOSITORY,
            pr,
            token: env.GITHUB_TOKEN,
            body: `${MARKER}\n${summary}`,
            warn
          })
        }
      } catch (e) { warn(`could not post the PR comment: ${e.message}`) }
    }

    if (Array.isArray(report.files) && report.files.length > 0 && report.files.every(f => Boolean(f.parseError))) {
      fail(`All ${report.files.length} analysed test file(s) failed to parse`)
    }
    if (inp.failOnCritical && critical > 0) fail(`${critical} critical issue(s) found (fail-on-critical)`)
    if (inp.minScore > 0 && score < inp.minScore) fail(`score ${score} is below min-score ${inp.minScore}`)
    if (secReport) {
      const gaps = Array.isArray(secReport.gaps) ? secReport.gaps : []
      const secParseErrors = Array.isArray(secReport.parseErrors) ? secReport.parseErrors : []
      if (secParseErrors.length > 0) {
        const msg = `${secParseErrors.length} test file(s) failed to parse during security-coverage analysis`
        if (inp.minSecurityCoverage > 0 || inp.failOnSecurityGap !== 'none') fail(msg)
        else warn(msg)
      }
      if (inp.failOnSecurityGap === 'critical' && gaps.some(g => g.severity === 'critical')) {
        fail('critical security coverage gap(s) found (fail-on-security-gap: critical)')
      } else if (inp.failOnSecurityGap === 'warning' && gaps.some(g => g.severity === 'critical' || g.severity === 'warning')) {
        fail('security coverage gap(s) found (fail-on-security-gap: warning)')
      }
      if (inp.minSecurityCoverage > 0 && secReport.coveragePct < inp.minSecurityCoverage) {
        fail(`security coverage ${secReport.coveragePct}% is below min-security-coverage ${inp.minSecurityCoverage}%`)
      }
    }
    return state
  } finally {
    if (ownTmp) cleanupTmp(tmp, state.outputs['sarif-file'], inp.uploadSarif)
  }
}

function nextPageUrl(linkHeader, expectedOrigin, warn) {
  if (!linkHeader) return null
  const m = /<([^>]+)>;\s*rel="next"/.exec(linkHeader)
  if (!m) return null
  try {
    const next = new URL(m[1])
    if (next.origin !== expectedOrigin) {
      warn?.('ignored cross-origin PR comments pagination link')
      return null
    }
    return next.href
  } catch {
    warn?.('ignored invalid PR comments pagination link')
    return null
  }
}

async function upsertComment({ fetchFn, apiBase, repo, pr, token, body, warn }) {
  const expectedOrigin = new URL(apiBase).origin
  const api = `${apiBase}/repos/${repo}/issues`
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'testpulse-action' }
  let existing = null
  let nextUrl = `${api}/${pr}/comments?per_page=100`
  for (let page = 0; page < 20 && nextUrl; page++) {
    const list = await fetchFn(nextUrl, { headers, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!list.ok) { warn(`could not read PR comments (${list.status}); the token may be read-only on forks`); return }
    const comments = await list.json()
    if (!Array.isArray(comments)) { warn('could not read PR comments: unexpected response format'); return }
    // only a bot's comment is ours: anyone can write the marker into their own comment
    existing = comments.find(c => c?.user?.type === 'Bot' && typeof c.body === 'string' && c.body.startsWith(MARKER)) ?? null
    if (existing) break
    nextUrl = nextPageUrl(list.headers?.get?.('link'), expectedOrigin, warn)
  }
  const res = existing
    ? await fetchFn(`${api}/comments/${existing.id}`, { method: 'PATCH', headers, body: JSON.stringify({ body }), redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    : await fetchFn(`${api}/${pr}/comments`, { method: 'POST', headers, body: JSON.stringify({ body }), redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!res.ok) warn(`could not write the PR comment (${res.status})`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(state => { process.exitCode = state.exitCode }).catch(e => { console.log(`::error::${escapeWorkflowCommand(e.message)}`); process.exitCode = 1 })
}

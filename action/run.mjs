#!/usr/bin/env node
// Entry point of the Testpulse GitHub Action. Installs the published CLI from npm, analyses the repository,
// writes outputs and a step summary, comments on the pull request and decides the exit status.
// All inputs arrive through TP_* environment variables (never interpolated into a shell), so a branch name or path
// cannot run commands. Dependencies are injectable so the logic is unit-tested without a runner (action/run.test.mjs).
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MARKER = '<!-- testpulse-report -->'
const bool = (v, d) => (v === undefined || v === '' ? d : String(v).toLowerCase() === 'true')

/** GitHub rejects longer comment bodies. */
const MAX_OUTPUT_CHARS = 60_000
const CLI_SUBCOMMANDS = new Set([
  'ai-coverage', 'audit-mcp', 'judge', 'judge-eval', 'security-coverage',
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
function codeBlock(text) {
  const clipped = text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n… output truncated` : text
  const longest = Math.max(0, ...(clipped.match(/`+/g) ?? []).map(m => m.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return [fence, clipped, fence]
}

export function parseInputs(env) {
  const i = {
    path: env.TP_PATH || '.',
    failOnCritical: bool(env.TP_FAIL_ON_CRITICAL, true),
    minScore: env.TP_MIN_SCORE === undefined || env.TP_MIN_SCORE === '' ? 0 : Number(env.TP_MIN_SCORE),
    commentOnPr: bool(env.TP_COMMENT_ON_PR, true),
    changedSince: env.TP_CHANGED_SINCE || '',
    uploadSarif: bool(env.TP_UPLOAD_SARIF, false),
    junit: env.TP_JUNIT || '',
    apiUrl: env.TP_API_URL || '',
    project: env.TP_PROJECT || '',
    version: env.TP_VERSION || '~0.4.0',
    localCli: env.TP_LOCAL_CLI || ''
  }
  if (i.path.startsWith('-')) throw new Error('path must not start with "-"')
  if (CLI_SUBCOMMANDS.has(i.path)) throw new Error(`path "${i.path}" collides with a CLI subcommand; prefix it with "./${i.path}"`)
  if (!Number.isInteger(i.minScore) || i.minScore < 0 || i.minScore > 100) throw new Error('min-score must be an integer between 0 and 100')
  if (!/^[A-Za-z0-9.~^*_-]+$/.test(i.version)) throw new Error('testpulse-version must be a semver range or dist-tag such as ~0.4.0, ^0.2 or latest')
  if (i.changedSince && !/^[A-Za-z0-9_./~^@-]+$/.test(i.changedSince)) throw new Error('changed-since must be a plain git ref')
  if ((i.apiUrl && !i.project) || (!i.apiUrl && i.project)) throw new Error('api-url and project must be set together')
  if (i.apiUrl && !/^https:\/\//.test(i.apiUrl)) throw new Error('api-url must be an https URL')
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

export async function main(env = process.env, deps = {}) {
  const run = deps.run ?? defaultRun
  const fetchFn = deps.fetch ?? globalThis.fetch
  const out = deps.out ?? ((line) => console.log(line))
  const tmp = deps.tmp ?? mkdtempSync(path.join(os.tmpdir(), 'testpulse-'))
  const write = deps.write ?? ((file, text) => appendFileSync(file, text))
  const state = { exitCode: 0, outputs: {} }
  const fail = (msg) => { out(`::error::${escapeWorkflowCommand(msg)}`); state.exitCode = 1 }
  const warn = (msg) => { out(`::warning::${escapeWorkflowCommand(msg)}`) }

  let inp
  try { inp = parseInputs(env) } catch (e) { fail(e.message); return state }

  let cli
  if (inp.localCli) {
    cli = inp.localCli
  } else {
    // no install scripts and no tokens: nothing in the dependency tree needs either
    const install = run('npm', ['install', '--prefix', tmp, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', `testpulse@${inp.version}`], { env: withoutSecrets(process.env) })
    if (install.code !== 0) { fail(`could not install testpulse@${inp.version}: ${install.stderr.trim().split('\n').slice(-3).join(' ')}`); return state }
    cli = path.join(tmp, 'node_modules', 'testpulse', 'dist', 'index.js')
  }
  const node = process.execPath

  const common = [inp.path, ...(inp.changedSince ? ['--changed-since', inp.changedSince] : []), ...(inp.junit ? ['--junit', inp.junit] : [])]
  const pushArgs = inp.apiUrl ? ['--push', inp.apiUrl, '--project', inp.project] : []
  const cliEnv = { ...withoutSecrets(process.env), ...(env.TP_TOKEN ? { TESTPULSE_TOKEN: env.TP_TOKEN } : {}) }

  const text = run(node, [cli, ...common, ...pushArgs, '--no-exit'], { env: cliEnv })
  printUntrusted(out, text.stderr ? `${text.stdout}\n${text.stderr}` : text.stdout)
  if (text.code !== 0) { fail(`testpulse exited with ${text.code}`); return state }

  const jsonFile = path.join(tmp, 'result.json')
  const json = run(node, [cli, ...common, '--format', 'json', '--output', jsonFile, '--no-exit'], { env: cliEnv })
  let report
  try { report = JSON.parse(readFileSync(jsonFile, 'utf-8')) } catch { fail(`could not read the analysis result${json.code ? ` (exit ${json.code})` : ''}`); return state }
  const score = report.score
  const critical = report.files.reduce((n, f) => n + f.issues.filter(i => i.severity === 'critical').length, 0)
  const total = report.files.reduce((n, f) => n + f.issues.length, 0)
  state.outputs = { score: String(score), critical: String(critical) }

  if (inp.uploadSarif) {
    const sarif = path.join(tmp, 'testpulse.sarif') // never write into the user's workspace
    const r = run(node, [cli, ...common, '--format', 'sarif', '--output', sarif, '--no-exit'], { env: cliEnv })
    if (r.code === 0) state.outputs['sarif-file'] = sarif; else warn('could not produce the SARIF report')
  }

  const summary = [
    `## Testpulse: quality score ${score}/100`, '',
    `**${critical}** critical issue(s), **${total}** issue(s) in total`, '',
    '<details><summary>Full output</summary>', '', ...codeBlock(text.stdout.trim()), '', '</details>', ''
  ].join('\n')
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

  if (inp.failOnCritical && critical > 0) fail(`${critical} critical issue(s) found (fail-on-critical)`)
  if (inp.minScore > 0 && score < inp.minScore) fail(`score ${score} is below min-score ${inp.minScore}`)
  return state
}

function nextPageUrl(linkHeader) {
  if (!linkHeader) return null
  const m = /<([^>]+)>;\s*rel="next"/.exec(linkHeader)
  return m ? m[1] : null
}

async function upsertComment({ fetchFn, apiBase, repo, pr, token, body, warn }) {
  const api = `${apiBase}/repos/${repo}/issues`
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'testpulse-action' }
  let existing = null
  let nextUrl = `${api}/${pr}/comments?per_page=100`
  for (let page = 0; page < 20 && nextUrl; page++) {
    const list = await fetchFn(nextUrl, { headers })
    if (!list.ok) { warn(`could not read PR comments (${list.status}); the token may be read-only on forks`); return }
    const comments = await list.json()
    // only a bot's comment is ours: anyone can write the marker into their own comment
    existing = comments.find(c => c.user?.type === 'Bot' && typeof c.body === 'string' && c.body.startsWith(MARKER)) ?? null
    if (existing) break
    nextUrl = nextPageUrl(list.headers?.get?.('link'))
  }
  const res = existing
    ? await fetchFn(`${api}/comments/${existing.id}`, { method: 'PATCH', headers, body: JSON.stringify({ body }) })
    : await fetchFn(`${api}/${pr}/comments`, { method: 'POST', headers, body: JSON.stringify({ body }) })
  if (!res.ok) warn(`could not write the PR comment (${res.status})`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(state => { process.exitCode = state.exitCode }).catch(e => { console.log(`::error::${escapeWorkflowCommand(e.message)}`); process.exitCode = 1 })
}

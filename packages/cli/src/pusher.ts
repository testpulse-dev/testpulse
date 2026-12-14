import path from 'path'
import type { AnalysisResult, EndpointCoverage, ScenarioRunResult } from './types.js'
import type { Summary } from './reporter/index.js'

export const HTTP_TIMEOUT_MS = 30_000

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

/**
 * Validates an upload URL before sending data (and especially bearer tokens).
 * Refuses non-HTTP(S) protocols and blocks sending tokens over plain http:// to non-loopback hosts
 * unless TESTPULSE_ALLOW_INSECURE_HTTP=1 is explicitly set.
 */
export function assertSafeUploadUrl(rawUrl: string, hasToken: boolean): void {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid API URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported API URL protocol "${parsed.protocol}" — use https://`)
  }
  if (parsed.protocol === 'http:' && hasToken && !isLoopbackHost(parsed.hostname)) {
    if (process.env.TESTPULSE_ALLOW_INSECURE_HTTP === '1') {
      console.error(`Warning: sending authentication token over unencrypted http:// to ${parsed.hostname}`)
      return
    }
    throw new Error(
      `Refusing to send authentication token over unencrypted http:// to ${parsed.hostname}. ` +
      `Use https:// (or set TESTPULSE_ALLOW_INSECURE_HTTP=1 to override on a trusted private network).`
    )
  }
}

export interface PushOptions {
  url: string
  projectSlug: string
  projectName?: string
  commitSha?: string
  branch?: string
  endpoints?: EndpointCoverage[]
  scenarioResults?: ScenarioRunResult[]
  token?: string
  /** File paths are sent relative to this directory, not as paths on the machine that ran the analysis. */
  rootDir?: string
}

export async function pushRun(
  results: AnalysisResult[],
  summary: Summary,
  opts: PushOptions
): Promise<void> {
  const relative = (file: string) => (opts.rootDir ? path.relative(opts.rootDir, file).replace(/\\/g, '/') : file)
  const payload = {
    projectSlug: opts.projectSlug,
    projectName: opts.projectName,
    commitSha: opts.commitSha ?? process.env.GITHUB_SHA,
    branch: opts.branch ?? process.env.GITHUB_REF_NAME,
    score: summary.score,
    filesScanned: summary.filesScanned,
    issues: results.flatMap(r => r.issues.map(i => ({
      file: relative(r.file),
      line: i.line,
      rule: i.rule,
      severity: i.severity,
      message: i.message,
      fingerprint: i.fingerprint,
      scenarioName: i.scenarioName
    }))),
    endpoints: (opts.endpoints ?? []).map(e => (e.file ? { ...e, file: relative(e.file) } : e)),
    scenarioResults: opts.scenarioResults ?? []
  }

  const endpoint = opts.url.replace(/\/$/, '') + '/api/runs'
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const token = opts.token ?? process.env.TESTPULSE_TOKEN
  assertSafeUploadUrl(endpoint, Boolean(token))
  if (token) headers['authorization'] = `Bearer ${token}`

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  })

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Push failed: ${res.status} ${res.statusText} — ${body}`)
  }

  const data = await res.json() as { runId: string }
  console.log(`Pushed run ${data.runId} to ${endpoint}`)
}

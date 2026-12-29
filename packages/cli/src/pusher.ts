import path from 'path'
import type { AnalysisResult, EndpointCoverage, ScenarioRunResult } from './types.js'
import type { Summary } from './reporter/index.js'
import { redactSecrets } from './utils/redact.js'
import { oneLine } from './utils/text.js'

export const HTTP_TIMEOUT_MS = 30_000
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

export async function readBoundedText(res: Response, maxBytes: number, label = 'HTTP response'): Promise<string> {
  const cl = res.headers.get('content-length')
  if (cl !== null) {
    const clNum = Number(cl)
    if (Number.isFinite(clNum) && clNum > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`${label} exceeded ${maxBytes} byte limit`)
    }
  }
  if (!res.body) {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf-8') > maxBytes) throw new Error(`${label} exceeded ${maxBytes} byte limit`)
    return text
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`${label} exceeded ${maxBytes} byte limit`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf-8')
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

/**
 * Validates an upload URL before sending payloads or bearer tokens.
 * Refuses non-HTTP(S) protocols and blocks plain http:// to non-loopback hosts
 * unless TESTPULSE_ALLOW_INSECURE_HTTP=1 is explicitly set.
 */
export function assertSafeUploadUrl(rawUrl: string, hasToken: boolean): void {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid API URL: ${oneLine(redactSecrets(rawUrl))}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported API URL protocol "${parsed.protocol}" — use https://`)
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    const subject = hasToken ? 'authentication token and payload' : 'payload'
    if (process.env.TESTPULSE_ALLOW_INSECURE_HTTP === '1') {
      console.error(`Warning: sending ${subject} over unencrypted http:// to ${parsed.hostname}`)
      return
    }
    throw new Error(
      `Refusing to send ${subject} over unencrypted http:// to ${parsed.hostname} (only loopback hosts localhost/127.0.0.1/::1 may use http://). ` +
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
      scenarioName: i.scenarioName != null ? redactSecrets(i.scenarioName) : i.scenarioName
    }))),
    endpoints: (opts.endpoints ?? []).map(e => ({
      ...e,
      ...(e.file ? { file: relative(e.file) } : {}),
      path: redactSecrets(e.path),
      scenarioName: redactSecrets(e.scenarioName)
    })),
    scenarioResults: (opts.scenarioResults ?? []).map(s => ({
      ...s,
      failureMessage: s.failureMessage != null ? redactSecrets(s.failureMessage) : s.failureMessage,
      failureDetail: s.failureDetail != null ? redactSecrets(s.failureDetail) : s.failureDetail
    }))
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
    redirect: 'error',
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  })

  if (!res.ok) {
    const body = await readBoundedText(res, MAX_RESPONSE_BYTES, 'Push response')
    throw new Error(`Push failed: ${res.status} ${oneLine(res.statusText)} — ${oneLine(redactSecrets(body)).slice(0, 500)}`)
  }

  const raw = await readBoundedText(res, MAX_RESPONSE_BYTES, 'Push response')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`Push failed: invalid JSON response from ${oneLine(redactSecrets(endpoint))}`)
  }
  const runId = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).runId
    : undefined
  if (typeof runId !== 'string' || runId.length === 0) {
    throw new Error('Push failed: server response missing valid runId')
  }
  console.log(`Pushed run ${oneLine(redactSecrets(runId))} to ${oneLine(redactSecrets(endpoint))}`)
}

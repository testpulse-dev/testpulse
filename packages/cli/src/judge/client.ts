import { assertSafeUploadUrl } from '../pusher.js'
import { readBoundedText } from '../utils/http.js'
import { redactSecrets } from '../utils/redact.js'
import { oneLine } from '../utils/text.js'
import { buildSystemPrompt, TOOL } from './prompt.js'

export const MAX_JUDGE_RESPONSE_BYTES = 5 * 1024 * 1024

export type JudgeProvider = 'anthropic' | 'openai'

export interface Evaluation {
  test_name: string
  score: number
  verifies_stated_behavior: 'yes' | 'partly' | 'no'
  would_catch_regression: boolean
  missing_cases: string[]
  reasoning: string
  suggested_test?: string
}

export interface JudgeClientOptions {
  apiKey: string
  model: string
  provider?: JudgeProvider
  baseUrl?: string
  timeoutMs?: number
  /** Base retry delay in milliseconds (default: 1000; delay = retryDelayMs * 2 ** attempt). */
  retryDelayMs?: number
  /** Per-call random boundary nonce referenced in the system prompt for prompt isolation. */
  boundaryNonce?: string
}

const VALID_VERIFIES = new Set(['yes', 'partly', 'no'])

/**
 * Strict runtime validation of LLM response payloads against the Evaluation schema.
 * Rejects non-object/non-array payloads and filters out malformed or out-of-range entries.
 */
export function validateEvaluations(raw: unknown): Evaluation[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Judge returned no structured evaluations')
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.evaluations)) {
    throw new Error('Judge returned no structured evaluations')
  }

  const valid: Evaluation[] = []
  for (const item of obj.evaluations) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const e = item as Record<string, unknown>
    if (typeof e.test_name !== 'string' || e.test_name.trim().length === 0) continue
    if (typeof e.score !== 'number' || !Number.isInteger(e.score) || e.score < 1 || e.score > 5) continue
    if (typeof e.verifies_stated_behavior !== 'string' || !VALID_VERIFIES.has(e.verifies_stated_behavior)) continue
    if (typeof e.would_catch_regression !== 'boolean') continue
    if (!Array.isArray(e.missing_cases) || !e.missing_cases.every(m => typeof m === 'string')) continue
    if (typeof e.reasoning !== 'string') continue
    if (e.suggested_test !== undefined && typeof e.suggested_test !== 'string') continue

    valid.push({
      test_name: e.test_name.slice(0, 500),
      score: e.score,
      verifies_stated_behavior: e.verifies_stated_behavior as Evaluation['verifies_stated_behavior'],
      would_catch_regression: e.would_catch_regression,
      missing_cases: e.missing_cases.slice(0, 3).map(m => m.slice(0, 300)),
      reasoning: e.reasoning.slice(0, 300),
      ...(typeof e.suggested_test === 'string' && e.suggested_test.length > 0
        ? { suggested_test: e.suggested_test.slice(0, 4000) }
        : {})
    })
  }
  return valid
}

/** Resolve the Anthropic messages endpoint from a base URL, avoiding `/v1/v1/messages` duplication. */
export function resolveAnthropicUrl(baseUrl?: string): string {
  const u = new URL(baseUrl ?? 'https://api.anthropic.com')
  const p = u.pathname.replace(/\/+$/, '')
  if (/\/messages$/i.test(p)) {
    u.pathname = p
  } else if (/\/v\d+$/i.test(p)) {
    u.pathname = `${p}/messages`
  } else {
    u.pathname = `${p}/v1/messages`
  }
  return u.toString()
}

/** Resolve the OpenAI-compatible chat completions endpoint from a base URL (supports OpenAI, Azure, Gemini, Ollama). */
export function resolveOpenAiUrl(baseUrl?: string): string {
  const u = new URL(baseUrl ?? 'https://api.openai.com/v1')
  const p = u.pathname.replace(/\/+$/, '')
  if (/\/chat\/completions$/i.test(p)) {
    u.pathname = p
  } else if (/\/(?:v\d+(?:beta)?(?:\/openai)?|openai(?:\/deployments\/[^/]+)?)$/i.test(p)) {
    u.pathname = `${p}/chat/completions`
  } else {
    u.pathname = `${p}/v1/chat/completions`
  }
  return u.toString()
}

function parseJsonObjectFromText(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced ? fenced[1].trim() : trimmed
  try {
    return JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try { return JSON.parse(candidate.slice(start, end + 1)) } catch { return null }
    }
    return null
  }
}

function extractOpenAiPayload(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const choices = (data as Record<string, unknown>).choices
  if (!Array.isArray(choices) || choices.length === 0) return null
  const first = choices[0] as Record<string, unknown> | undefined
  const message = first?.message as Record<string, unknown> | undefined
  if (!message || typeof message !== 'object') return null

  const toolCalls = message.tool_calls
  if (Array.isArray(toolCalls)) {
    const match = toolCalls.find(tc => {
      if (!tc || typeof tc !== 'object') return false
      const fn = (tc as Record<string, unknown>).function as Record<string, unknown> | undefined
      return fn?.name === TOOL.name
    }) as Record<string, unknown> | undefined
    const args = (match?.function as Record<string, unknown> | undefined)?.arguments
    if (typeof args === 'string') {
      try { return JSON.parse(args) } catch { return null }
    }
    if (args && typeof args === 'object') return args
  }

  // Fallback for OpenAI-compatible endpoints (e.g., local Ollama models) returning JSON directly in content
  if (typeof message.content === 'string' && message.content.trim().length > 0) {
    return parseJsonObjectFromText(message.content)
  }
  return null
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1' || u.hostname === '[::1]'
  } catch {
    return false
  }
}

export interface ResolvedJudgeConfig {
  provider: JudgeProvider
  apiKey: string
  model: string
  baseUrl?: string
}

export function resolveJudgeConfig(env: NodeJS.ProcessEnv = process.env): ResolvedJudgeConfig | { error: string } {
  const rawProvider = env.TESTPULSE_JUDGE_PROVIDER?.trim().toLowerCase()
  if (rawProvider && rawProvider !== 'anthropic' && rawProvider !== 'openai') {
    return { error: `TESTPULSE_JUDGE_PROVIDER must be "anthropic" or "openai" (got "${rawProvider}")` }
  }

  let provider: JudgeProvider
  if (rawProvider === 'anthropic' || rawProvider === 'openai') {
    provider = rawProvider
  } else if (env.ANTHROPIC_API_KEY) {
    provider = 'anthropic'
  } else if (env.OPENAI_API_KEY) {
    provider = 'openai'
  } else {
    provider = 'anthropic'
  }

  const baseUrl = env.TESTPULSE_JUDGE_BASE_URL?.trim() || undefined
  const apiKey = provider === 'openai'
    ? (env.TESTPULSE_JUDGE_API_KEY ?? env.OPENAI_API_KEY ?? '')
    : (env.TESTPULSE_JUDGE_API_KEY ?? env.ANTHROPIC_API_KEY ?? '')

  // Local OpenAI-compatible endpoints (e.g. Ollama on localhost) often do not require an API key.
  const localOpenAi = provider === 'openai' && baseUrl !== undefined && isLoopbackUrl(baseUrl)
  if (!apiKey && !localOpenAi) {
    return {
      error: provider === 'openai'
        ? 'Needs OPENAI_API_KEY or TESTPULSE_JUDGE_API_KEY (bring your own key; local Ollama URLs on localhost work without a key).'
        : 'Needs ANTHROPIC_API_KEY (or set TESTPULSE_JUDGE_PROVIDER=openai with OPENAI_API_KEY / TESTPULSE_JUDGE_API_KEY). Test code is sent with secrets redacted.'
    }
  }

  const defaultModel = provider === 'openai' ? 'gpt-4o-mini' : 'claude-haiku-4-5-20251001'
  return {
    provider,
    apiKey,
    model: env.TESTPULSE_JUDGE_MODEL?.trim() || defaultModel,
    baseUrl
  }
}

export async function callJudge(userContent: string, opts: JudgeClientOptions): Promise<Evaluation[]> {
  const provider: JudgeProvider = opts.provider ?? 'anthropic'
  const systemPrompt = buildSystemPrompt(opts.boundaryNonce)

  if (opts.baseUrl !== undefined) {
    assertSafeUploadUrl(opts.baseUrl, Boolean(opts.apiKey))
  }
  const url = provider === 'openai'
    ? resolveOpenAiUrl(opts.baseUrl)
    : resolveAnthropicUrl(opts.baseUrl)

  const headers: Record<string, string> = provider === 'openai'
    ? {
        'content-type': 'application/json',
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {})
      }
    : {
        'content-type': 'application/json',
        'x-api-key': opts.apiKey,
        'anthropic-version': '2023-06-01'
      }

  const body = provider === 'openai'
    ? JSON.stringify({
        model: opts.model,
        max_tokens: 4096,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent }
        ],
        tools: [{
          type: 'function',
          function: {
            name: TOOL.name,
            description: TOOL.description,
            parameters: TOOL.input_schema
          }
        }],
        tool_choice: { type: 'function', function: { name: TOOL.name } }
      })
    : JSON.stringify({
        model: opts.model,
        max_tokens: 4096,
        system: systemPrompt,
        tools: [TOOL],
        tool_choice: { type: 'tool', name: TOOL.name },
        messages: [{ role: 'user', content: userContent }]
      })

  const retryDelayMs = opts.retryDelayMs ?? 1000
  let lastErr = 'unknown error'
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, retryDelayMs * 2 ** attempt))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: controller.signal
      })
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {})
        throw new Error(`Judge API redirect rejected (HTTP ${res.status})`)
      }
      if (res.status === 429 || res.status >= 500) {
        await res.body?.cancel().catch(() => {})
        lastErr = `HTTP ${res.status}`
        continue
      }
      if (!res.ok) {
        // never echo the request (it contains code); redact and bound the API error body
        const text = await readBoundedText(res, MAX_JUDGE_RESPONSE_BYTES, 'Judge API response')
        throw new Error(`Judge API error ${res.status}: ${oneLine(redactSecrets(text)).slice(0, 300)}`)
      }
      const rawText = await readBoundedText(res, MAX_JUDGE_RESPONSE_BYTES, 'Judge API response')
      let data: unknown
      try {
        data = JSON.parse(rawText)
      } catch {
        throw new Error('Judge returned invalid JSON')
      }
      if (provider === 'openai') {
        const payload = extractOpenAiPayload(data)
        return validateEvaluations(payload)
      }
      const anthropicData = data as { content?: Array<{ type: string; name?: string; input?: unknown }> }
      const block = anthropicData.content?.find(c => c.type === 'tool_use' && c.name === TOOL.name)
      return validateEvaluations(block?.input)
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Judge')) throw err
      if (err instanceof TypeError && /redirect/i.test(String((err as { cause?: unknown }).cause ?? err.message))) {
        throw new Error('Judge API redirect rejected')
      }
      lastErr = oneLine(redactSecrets(err instanceof Error ? err.message : String(err)))
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error(`Judge request failed after retries: ${lastErr}`)
}

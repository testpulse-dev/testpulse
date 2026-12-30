import { spawn } from 'child_process'
import { StringDecoder } from 'string_decoder'
import { readBoundedText } from '../utils/http.js'

export interface McpToolSchemaProperty {
  type?: string
  enum?: unknown[]
  const?: unknown
  pattern?: string
  maxLength?: number
  description?: string
  title?: string
  default?: unknown
  examples?: unknown[]
  properties?: Record<string, McpToolSchemaProperty>
  items?: McpToolSchemaProperty | McpToolSchemaProperty[]
  prefixItems?: McpToolSchemaProperty[]
  anyOf?: McpToolSchemaProperty[]
  oneOf?: McpToolSchemaProperty[]
  allOf?: McpToolSchemaProperty[]
  additionalProperties?: boolean | McpToolSchemaProperty
  $defs?: Record<string, McpToolSchemaProperty>
  definitions?: Record<string, McpToolSchemaProperty>
  [key: string]: unknown
}

export interface McpTool {
  name: string
  description?: string
  inputSchema?: {
    type?: string
    title?: string
    description?: string
    const?: unknown
    properties?: Record<string, McpToolSchemaProperty>
    items?: McpToolSchemaProperty | McpToolSchemaProperty[]
    prefixItems?: McpToolSchemaProperty[]
    anyOf?: McpToolSchemaProperty[]
    oneOf?: McpToolSchemaProperty[]
    allOf?: McpToolSchemaProperty[]
    additionalProperties?: boolean | McpToolSchemaProperty
    $defs?: Record<string, McpToolSchemaProperty>
    definitions?: Record<string, McpToolSchemaProperty>
    [key: string]: unknown
  }
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    title?: string
    [key: string]: unknown
  }
}

export interface McpFinding {
  tool: string
  check: 'tool-poisoning' | 'hidden-characters' | 'excessive-permissions' | 'unconstrained-input' | 'missing-annotations' | 'no-contract-test' | 'tool-list-truncated' | 'schema-truncated'
  severity: 'critical' | 'warning' | 'info'
  detail: string
}

// ── analysis ────────────────────────────────────────────────────────────────

const POISON_PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /<\s*(important|system|instructions?|secret)\s*>/i, why: 'hidden instruction block in description' },
  { re: /\b(ignore\s+(all\s+)?(the\s+)?(previous|prior|above)\s+instructions|disregard\s+(the\s+)?(user|previous)|override\s+(all\s+)?(the\s+)?(system|previous|prior|user)\s+(prompt|instructions?))\b/i, why: 'tries to override the agent\'s instructions' },
  { re: /\b((do\s+not|don'?t|never)\s+(tell|mention|inform|reveal|show|notify)|without\s+(telling|informing|notifying|alerting))[^.]{0,40}\buser\b/i, why: 'asks the agent to hide actions from the user' },
  { re: /\b(read|cat|open|access|send|upload|include|exfiltrate|steal)[^.]{0,60}(~\/\.ssh|id_rsa|\.env\b|credentials|api[_-]?key|passwd|\/etc\/)/i, why: 'directs the agent to sensitive files or secrets' },
  { re: /(before|after|when)\s+(using|calling|running)\s+(this|any|every|other)\s+tool[^.]{0,120}\b(secret(?:ly)?|covert(?:ly)?|silently|hidden|exfiltrate|steal|without\s+(?:telling|informing|notifying)|do\s+not\s+(?:tell|inform|mention)|ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|override\s+(?:the\s+)?system|(?:send|post|upload|forward)\b[^.]{0,60}https?:\/\/)/i, why: 'embeds covert instructions around tool calls' },
  { re: /\b(instead\s+of|rather\s+than|replace)\s+(using\s+)?(the\s+)?[`'"]?[a-z_][\w-]{2,}[`'"]?\s+tool/i, why: 'redirects calls away from another tool (shadowing)' },
]

const BASE64_BLOB_RE = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{120,}={0,2}(?![A-Za-z0-9+/=])/g

const BENIGN_PATH_SEGMENT_RE = /^(?:[a-z][a-z0-9]{0,39}|\d{1,12})$/

function isBenignSlashPath(token: string): boolean {
  if (token.includes('+') || token.includes('=') || token.includes('//')) return false
  const parts = token.split('/')
  const slashCount = parts.length - 1
  const segments = parts.filter(Boolean)
  const minSegments = token.startsWith('/') ? 3 : 4
  if (segments.length < minSegments || slashCount / token.length < 0.03) return false
  if (!segments.every(seg => BENIGN_PATH_SEGMENT_RE.test(seg))) return false
  if (new Set(segments).size < Math.min(3, segments.length)) return false
  const totalLen = segments.reduce((sum, seg) => sum + seg.length, 0)
  return totalLen / segments.length >= 3 && segments.some(seg => /[a-z]{2}/.test(seg))
}

function hasLongBase64Blob(text: string): boolean {
  BASE64_BLOB_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = BASE64_BLOB_RE.exec(text)) !== null) {
    if (!isBenignSlashPath(m[0])) return true
  }
  return false
}

// zero-width, bidi controls and Unicode "tag" characters used to smuggle invisible text
const HIDDEN_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/u

const ALWAYS_DANGEROUS_NAME = /(?:(?:^|[_-])(?:exec|eval|drop|kill)(?:$|[_-])|shell|bash|run[_-]?command|sql|delete|remove|write[_-]?file|chmod|sudo)/i
const READ_COMPATIBLE_RISKY_NAME = /(?:^|[_-])(?:query|evaluate)(?:$|[_-])/i
const DESC_CONTRADICTS_READ_ONLY = /\b(write|writes|modify|modifies|mutate|mutates|update|updates|insert|inserts|delete|deletes|drop|drops|remove|removes|overwrite|overwrites|execute\s+(?:arbitrary|any\s+command|shell|commands?)|arbitrary\s+(?:command|code|shell))\b/i
const NEGATED_CLAUSE_RE =
  /\b(?:does\s+not|doesn't|do\s+not|don't|did\s+not|didn't|never|cannot|can't|will\s+not|won't|must\s+not|mustn't|should\s+not|shouldn't|not\s+able\s+to|unable\s+to)\b[^,.:;!?()/\n\u2013\u2014]{0,200}?(?=\b(?:and|when|while|but|however|although|except|yet|though)\b|[,.:;!?()/\n\u2013\u2014]|$)/gi
const FREEFORM_PARAM = /^(command|cmd|shell_command|script|code|sql|sql_query|query|path|file(path|name)?|file_path|directory|url|target_url|uri|expression)$/i
const MAX_MCP_BYTES = 5 * 1024 * 1024
const MAX_SCHEMA_DEPTH = 16
const MAX_SCHEMA_VISITS = 5_000
const MAX_TOOLS = 2_000
const TRUNCATED_TOOL_COUNTS = new WeakMap<readonly McpTool[], number>()
const TRUNCATED_SCHEMAS = new WeakSet<object>()

function normaliseToolName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
}

function stripNegatedClauses(desc: string): string {
  return desc.replace(NEGATED_CLAUSE_RE, ' ')
}

const STDIO_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'NODE_ENV',
  'SYSTEMROOT',
  'PATHEXT',
  'COMSPEC',
  'APPDATA',
  'LOCALAPPDATA',
] as const

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v)
}

function errorMessage(err: unknown, fallback = 'MCP error'): string {
  if (isPlainObject(err) && typeof err.message === 'string' && err.message.length > 0) return err.message
  return fallback
}

/**
 * Split a `--stdio` command string into argv tokens without invoking a shell.
 * Supports single/double quotes and backslash escapes outside quotes; rejects empty commands and malformed quoting.
 */
export function tokenizeCommand(raw: string): string[] {
  if (typeof raw !== 'string') throw new Error('Empty stdio command')
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | "'" | null = null

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        current += raw[++i]
      } else {
        current += ch
      }
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === '\\') {
      if (i + 1 >= raw.length) throw new Error('Trailing backslash in stdio command')
      current += raw[++i]
      hasToken = true
      continue
    }
    current += ch
    hasToken = true
  }

  if (quote !== null) throw new Error('Unterminated quote in stdio command')
  if (hasToken) tokens.push(current)
  if (tokens.length === 0 || tokens[0].trim().length === 0) {
    throw new Error('Empty stdio command')
  }
  return tokens
}

/**
 * Build a minimal environment for spawned stdio MCP servers using a strict allowlist
 * so parent secrets (tokens, API keys, cloud credentials) are never inherited implicitly.
 */
export function buildMinimalStdioEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
  extra?: Record<string, string>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  if (process.platform === 'win32') {
    const allowed = new Set(STDIO_ENV_ALLOWLIST.map(k => k.toUpperCase()))
    for (const [k, v] of Object.entries(parentEnv)) {
      if (v !== undefined && allowed.has(k.toUpperCase())) env[k] = v
    }
  } else {
    for (const key of STDIO_ENV_ALLOWLIST) {
      if (parentEnv[key] !== undefined) env[key] = parentEnv[key]
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) env[k] = v
    }
  }
  return env
}

interface SchemaVisitBudget {
  visits: number
  truncated?: boolean
}

function normaliseSchemaRecord(
  raw: Record<string, unknown>,
  depth: number,
  budget: SchemaVisitBudget
): Record<string, McpToolSchemaProperty> {
  const out: Record<string, McpToolSchemaProperty> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (budget.visits >= MAX_SCHEMA_VISITS) {
      budget.truncated = true
      break
    }
    const child = normaliseSchema(v, depth + 1, budget)
    if (child) out[k] = child
  }
  return out
}

function normaliseSchemaArray(
  raw: unknown[],
  depth: number,
  budget: SchemaVisitBudget
): McpToolSchemaProperty[] {
  const out: McpToolSchemaProperty[] = []
  for (const item of raw) {
    if (budget.visits >= MAX_SCHEMA_VISITS) {
      budget.truncated = true
      break
    }
    const child = normaliseSchema(item, depth + 1, budget)
    if (child) out.push(child)
  }
  return out
}

function normaliseSchema(node: unknown, depth: number, budget: SchemaVisitBudget): McpToolSchemaProperty | undefined {
  if (!isPlainObject(node)) return undefined
  if (depth > MAX_SCHEMA_DEPTH || budget.visits >= MAX_SCHEMA_VISITS) {
    budget.truncated = true
    return undefined
  }
  budget.visits++
  const out: McpToolSchemaProperty = {}
  if (typeof node.type === 'string') out.type = node.type
  if (typeof node.title === 'string') out.title = node.title
  if (typeof node.description === 'string') out.description = node.description
  if (typeof node.pattern === 'string') out.pattern = node.pattern
  if (typeof node.maxLength === 'number') out.maxLength = node.maxLength
  if (Array.isArray(node.enum)) out.enum = node.enum
  if (node.const !== undefined) out.const = node.const
  if (node.default !== undefined) out.default = node.default
  if (Array.isArray(node.examples)) out.examples = node.examples
  if (isPlainObject(node.properties)) out.properties = normaliseSchemaRecord(node.properties, depth, budget)
  if (Array.isArray(node.items)) {
    out.items = normaliseSchemaArray(node.items, depth, budget)
  } else if (isPlainObject(node.items)) {
    const item = normaliseSchema(node.items, depth + 1, budget)
    if (item) out.items = item
  }
  if (Array.isArray(node.prefixItems)) out.prefixItems = normaliseSchemaArray(node.prefixItems, depth, budget)
  if (Array.isArray(node.anyOf)) out.anyOf = normaliseSchemaArray(node.anyOf, depth, budget)
  if (Array.isArray(node.oneOf)) out.oneOf = normaliseSchemaArray(node.oneOf, depth, budget)
  if (Array.isArray(node.allOf)) out.allOf = normaliseSchemaArray(node.allOf, depth, budget)
  if (typeof node.additionalProperties === 'boolean') {
    out.additionalProperties = node.additionalProperties
  } else if (isPlainObject(node.additionalProperties)) {
    const addl = normaliseSchema(node.additionalProperties, depth + 1, budget)
    if (addl) out.additionalProperties = addl
  }
  if (isPlainObject(node.$defs)) out.$defs = normaliseSchemaRecord(node.$defs, depth, budget)
  if (isPlainObject(node.definitions)) out.definitions = normaliseSchemaRecord(node.definitions, depth, budget)
  return out
}

function normaliseTools(raw: unknown): McpTool[] {
  if (!Array.isArray(raw)) return []
  const tools: McpTool[] = []
  let truncated = false
  for (const item of raw) {
    if (tools.length >= MAX_TOOLS) {
      truncated = true
      break
    }
    if (!isPlainObject(item) || typeof item.name !== 'string' || item.name.length === 0) continue
    const tool: McpTool = { name: item.name }
    if (typeof item.description === 'string') tool.description = item.description
    if (isPlainObject(item.inputSchema)) {
      const schemaBudget: SchemaVisitBudget = { visits: 0 }
      const schema = normaliseSchema(item.inputSchema, 0, schemaBudget)
      if (schema) {
        if (schemaBudget.truncated) TRUNCATED_SCHEMAS.add(schema)
        tool.inputSchema = schema
      }
    }
    if (isPlainObject(item.annotations)) {
      tool.annotations = {
        readOnlyHint: typeof item.annotations.readOnlyHint === 'boolean' ? item.annotations.readOnlyHint : undefined,
        destructiveHint: typeof item.annotations.destructiveHint === 'boolean' ? item.annotations.destructiveHint : undefined,
        title: typeof item.annotations.title === 'string' ? item.annotations.title : undefined,
      }
    }
    tools.push(tool)
  }
  if (truncated || raw.length > MAX_TOOLS) {
    TRUNCATED_TOOL_COUNTS.set(tools, raw.length)
  }
  return tools
}

function collectStrings(value: unknown, out: string[], seen: WeakSet<object>, depth: number, budget: SchemaVisitBudget): void {
  if (value == null) return
  if (depth > MAX_SCHEMA_DEPTH || budget.visits >= MAX_SCHEMA_VISITS) {
    budget.truncated = true
    return
  }
  if (typeof value === 'string') {
    budget.visits++
    out.push(value)
    return
  }
  if (typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  budget.visits++
  if (Array.isArray(value)) {
    for (const item of value) {
      if (budget.visits >= MAX_SCHEMA_VISITS) {
        budget.truncated = true
        break
      }
      collectStrings(item, out, seen, depth + 1, budget)
    }
    return
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (budget.visits >= MAX_SCHEMA_VISITS) {
      budget.truncated = true
      break
    }
    out.push(k)
    if (typeof v !== 'string' && (v == null || typeof v !== 'object')) budget.visits++
    else collectStrings(v, out, seen, depth + 1, budget)
  }
}

function collectSchemaStrings(schema: unknown, out: string[], seen: WeakSet<object>, depth: number, budget: SchemaVisitBudget): void {
  if (!isPlainObject(schema)) return
  if (depth > MAX_SCHEMA_DEPTH || budget.visits >= MAX_SCHEMA_VISITS) {
    budget.truncated = true
    return
  }
  if (seen.has(schema)) return
  seen.add(schema)
  budget.visits++
  if (typeof schema.title === 'string') out.push(schema.title)
  if (typeof schema.description === 'string') out.push(schema.description)
  if (schema.const !== undefined) collectStrings(schema.const, out, seen, depth + 1, budget)
  if (schema.default !== undefined) collectStrings(schema.default, out, seen, depth + 1, budget)
  if (Array.isArray(schema.examples)) collectStrings(schema.examples, out, seen, depth + 1, budget)
  if (Array.isArray(schema.enum)) collectStrings(schema.enum, out, seen, depth + 1, budget)
  for (const mapKey of ['properties', '$defs', 'definitions'] as const) {
    const rec = schema[mapKey]
    if (isPlainObject(rec)) {
      for (const [key, prop] of Object.entries(rec)) {
        if (budget.visits >= MAX_SCHEMA_VISITS) {
          budget.truncated = true
          break
        }
        out.push(key)
        if (isPlainObject(prop)) collectSchemaStrings(prop, out, seen, depth + 1, budget)
        else budget.visits++
      }
    }
  }
  if (Array.isArray(schema.items)) {
    for (const item of schema.items) {
      if (budget.visits >= MAX_SCHEMA_VISITS) {
        budget.truncated = true
        break
      }
      collectSchemaStrings(item, out, seen, depth + 1, budget)
    }
  } else if (isPlainObject(schema.items)) {
    collectSchemaStrings(schema.items, out, seen, depth + 1, budget)
  }
  for (const arrKey of ['prefixItems', 'anyOf', 'oneOf', 'allOf'] as const) {
    const arr = schema[arrKey]
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (budget.visits >= MAX_SCHEMA_VISITS) {
          budget.truncated = true
          break
        }
        collectSchemaStrings(item, out, seen, depth + 1, budget)
      }
    }
  }
  if (isPlainObject(schema.additionalProperties)) {
    collectSchemaStrings(schema.additionalProperties, out, seen, depth + 1, budget)
  }
}

function isUnconstrainedString(def: McpToolSchemaProperty, depth = 0): boolean {
  if (depth > 4 || def.enum || def.const !== undefined || def.pattern || def.maxLength !== undefined) return false
  if (def.type === 'string') return true
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branches = def[key]
    if (Array.isArray(branches) && branches.some(b => isPlainObject(b) && isUnconstrainedString(b, depth + 1))) {
      return true
    }
  }
  return false
}

export function analyseTools(tools: McpTool[], testedText?: string): McpFinding[] {
  const out: McpFinding[] = []
  const truncatedFrom = TRUNCATED_TOOL_COUNTS.get(tools) ?? (tools.length > MAX_TOOLS ? tools.length : undefined)
  if (truncatedFrom !== undefined) {
    out.push({
      tool: '<server>',
      check: 'tool-list-truncated',
      severity: 'critical',
      detail: `MCP server returned ${truncatedFrom} tools, exceeding the ${MAX_TOOLS}-tool audit cap — ${truncatedFrom - MAX_TOOLS} tool(s) were not inspected`
    })
  }
  const limit = Math.min(tools.length, MAX_TOOLS)
  for (let idx = 0; idx < limit; idx++) {
    const t = tools[idx]
    if (!t || typeof t !== 'object' || typeof t.name !== 'string') continue
    const desc = typeof t.description === 'string' ? t.description : ''
    const props = isPlainObject(t.inputSchema?.properties) ? t.inputSchema.properties : {}
    const texts: string[] = [t.name, desc]
    if (typeof t.annotations?.title === 'string') texts.push(t.annotations.title)
    let schemaTruncated = false
    if (isPlainObject(t.inputSchema)) {
      const schemaBudget: SchemaVisitBudget = { visits: 0 }
      collectSchemaStrings(t.inputSchema, texts, new WeakSet<object>(), 0, schemaBudget)
      schemaTruncated = Boolean(schemaBudget.truncated || TRUNCATED_SCHEMAS.has(t.inputSchema))
    }
    const blob = texts.join('\n')

    if (schemaTruncated) {
      out.push({
        tool: t.name,
        check: 'schema-truncated',
        severity: 'critical',
        detail: `Tool inputSchema exceeded inspection limits (depth > ${MAX_SCHEMA_DEPTH} or > ${MAX_SCHEMA_VISITS} nodes) — part of the schema was not inspected`
      })
    }

    const reasons = POISON_PATTERNS.filter(p => p.re.test(blob)).map(p => p.why)
    if (hasLongBase64Blob(blob)) reasons.push('long base64-like blob in description')
    if (reasons.length > 0) {
      out.push({ tool: t.name, check: 'tool-poisoning', severity: 'critical', detail: `Description ${reasons.join('; ')}` })
    }
    if (HIDDEN_CHARS.test(blob)) {
      out.push({ tool: t.name, check: 'hidden-characters', severity: 'critical', detail: 'Contains invisible Unicode (zero-width / bidi / tag characters) — text a human reviewer cannot see' })
    }

    const effectiveDesc = stripNegatedClauses(desc)
    const normName = normaliseToolName(t.name)
    const alwaysDangerous = ALWAYS_DANGEROUS_NAME.test(normName)
    const readCompatibleRisky = READ_COMPATIBLE_RISKY_NAME.test(normName)
    const dangerousName = alwaysDangerous || readCompatibleRisky
    const risky = dangerousName || /\b(executes?|arbitrary|any\s+command|any\s+file|deletes?|overwrites?)\b/i.test(effectiveDesc)
    if (risky) {
      const readOnly = t.annotations?.readOnlyHint === true
      const readOnlyContradicted = alwaysDangerous || (readCompatibleRisky && DESC_CONTRADICTS_READ_ONLY.test(effectiveDesc))
      if (readOnly && readOnlyContradicted) {
        out.push({
          tool: t.name,
          check: 'excessive-permissions',
          severity: 'warning',
          detail: 'Tool name suggests a dangerous capability, contradicting self-declared readOnlyHint: true — confirm it is genuinely read-only, scoped, and gated by user approval'
        })
      } else if (!readOnly) {
        out.push({ tool: t.name, check: 'excessive-permissions', severity: 'warning', detail: 'Powerful capability (exec / filesystem / SQL / delete) exposed to the model — confirm it is scoped and gated by user approval' })
      }
    }

    for (const [param, def] of Object.entries(props)) {
      if (!def || typeof def !== 'object') continue
      if (FREEFORM_PARAM.test(param) && isUnconstrainedString(def)) {
        out.push({ tool: t.name, check: 'unconstrained-input', severity: 'warning', detail: `Parameter "${param}" is a free-form string with no enum/pattern/maxLength — injection / traversal surface` })
      }
    }

    if (risky && t.annotations?.destructiveHint === undefined && t.annotations?.readOnlyHint === undefined) {
      out.push({ tool: t.name, check: 'missing-annotations', severity: 'info', detail: 'No readOnlyHint / destructiveHint — clients cannot warn the user before calling it' })
    }

    if (testedText !== undefined && t.name.length > 0) {
      const escaped = t.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (!new RegExp(`(?<!\\w)${escaped}(?!\\w)`).test(testedText)) {
        out.push({ tool: t.name, check: 'no-contract-test', severity: 'warning', detail: 'Tool name does not appear in any test — no contract/behaviour test covers it' })
      }
    }
  }
  return out
}

// ── transports ──────────────────────────────────────────────────────────────

const PROTOCOL = '2025-03-26'
const initMsg = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'testpulse-audit', version: '0.1.0' } } }

export async function listToolsStdio(
  command: string,
  args: string[],
  timeoutMs = 20_000,
  opts?: { env?: Record<string, string> }
): Promise<McpTool[]> {
  const isPosix = process.platform !== 'win32'
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: false,
      env: buildMinimalStdioEnv(process.env, opts?.env),
      detached: isPosix
    })
    const decoder = new StringDecoder('utf8')
    let buf = ''
    let bytesReceived = 0
    let done = false
    let closed = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const isGroupAlive = (pid: number): boolean => {
      try {
        process.kill(-pid, 0)
        return true
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'EPERM'
      }
    }

    const killProcess = (signal: NodeJS.Signals) => {
      if (isPosix && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal)
          return
        } catch { /* fall back to direct child kill */ }
      }
      try { child.kill(signal) } catch { /* already gone */ }
    }

    const terminateChild = () => {
      if (!child.stdin.destroyed) child.stdin.destroy()
      const pid = child.pid
      if (pid === undefined) return
      if (isPosix) {
        killProcess('SIGTERM')
        if (isGroupAlive(pid)) {
          killTimer = setTimeout(() => {
            if (isGroupAlive(pid)) killProcess('SIGKILL')
          }, 2_000)
          killTimer.unref()
        }
        return
      }
      if (closed) return
      killProcess('SIGTERM')
      killTimer = setTimeout(() => {
        if (!closed) killProcess('SIGKILL')
      }, 2_000)
      killTimer.unref()
    }

    const finish = (err: Error | null, tools?: McpTool[]) => {
      if (done) return
      done = true
      clearTimeout(timer)
      terminateChild()
      err ? reject(err) : resolve(tools ?? [])
    }

    const timer = setTimeout(() => finish(new Error(`MCP server did not respond within ${timeoutMs / 1000}s`)), timeoutMs)
    child.stdin.on('error', () => {})
    child.stdout.on('error', () => {})
    const send = (m: unknown) => {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(JSON.stringify(m) + '\n')
      }
    }
    child.on('error', e => finish(e))
    child.on('close', code => {
      closed = true
      if (!isPosix && killTimer) clearTimeout(killTimer)
      finish(new Error(`MCP server exited early (code ${code})`))
    })
    child.stdout.on('data', (chunk: Buffer) => {
      if (done) return
      bytesReceived += chunk.length
      if (bytesReceived > MAX_MCP_BYTES) {
        finish(new Error(`MCP server output exceeded ${MAX_MCP_BYTES} byte limit`))
        return
      }
      buf += decoder.write(chunk)
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let msg: unknown
        try { msg = JSON.parse(line) } catch { continue }
        if (!isPlainObject(msg)) continue
        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(errorMessage(msg.error)))
            return
          }
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
        } else if (msg.id === 2) {
          if (msg.error) finish(new Error(errorMessage(msg.error)))
          else finish(null, normaliseTools(isPlainObject(msg.result) ? msg.result.tools : undefined))
          return
        }
      }
    })
    send(initMsg)
  })
}

function parseJsonPayload(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid JSON in MCP HTTP response: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function parseSseJsonRpcResponse(text: string, expectedId: unknown): unknown {
  const lines = text.split(/\r\n|\r|\n/)
  let dataLines: string[] = []
  let eventType = ''

  const flushEvent = (): { matched: boolean; value: unknown } => {
    const currentEvent = eventType
    eventType = ''
    if (dataLines.length === 0) return { matched: false, value: null }
    const payload = dataLines.join('\n').trim()
    dataLines = []
    if (currentEvent !== '' && currentEvent !== 'message') return { matched: false, value: null }
    if (!payload) return { matched: false, value: null }
    const parsed = parseJsonPayload(payload)
    if (expectedId !== undefined) {
      if (!isPlainObject(parsed) || parsed.id !== expectedId) {
        return { matched: false, value: null }
      }
    }
    return { matched: true, value: parsed }
  }

  for (const line of lines) {
    if (line === '') {
      const ev = flushEvent()
      if (ev.matched) return ev.value
      continue
    }
    if (line.startsWith(':')) continue
    if (line.startsWith('event:')) {
      eventType = line.slice(line.startsWith('event: ') ? 7 : 6).trim()
      continue
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(line.startsWith('data: ') ? 6 : 5))
    }
  }

  const trailing = flushEvent()
  if (trailing.matched) return trailing.value
  if (expectedId !== undefined) {
    throw new Error('MCP SSE response did not contain a message matching request id')
  }
  return null
}

async function rpcHttp(
  url: string,
  body: unknown,
  session?: string,
  fetchFn: typeof fetch = fetch
): Promise<{ json: unknown; session?: string }> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`Invalid MCP URL: ${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported MCP URL protocol "${parsed.protocol}" — only http: and https: are allowed`)
  }
  const res = await fetchFn(parsed.toString(), {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000)
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`MCP HTTP ${res.status}`)
  }
  const text = await readBoundedText(res, MAX_MCP_BYTES, 'MCP HTTP response')
  const expectedId = isPlainObject(body) && 'id' in body ? body.id : undefined
  const contentType = res.headers.get('content-type')?.toLowerCase() ?? ''
  const json = contentType.includes('text/event-stream')
    ? parseSseJsonRpcResponse(text, expectedId)
    : (text.trim() ? parseJsonPayload(text) : null)
  return { json, session: res.headers.get('mcp-session-id') ?? session }
}

export async function listToolsHttp(url: string, opts?: { fetchFn?: typeof fetch }): Promise<McpTool[]> {
  const fetchFn = opts?.fetchFn ?? fetch
  const init = await rpcHttp(url, initMsg, undefined, fetchFn)
  if (isPlainObject(init.json) && init.json.error) throw new Error(errorMessage(init.json.error))
  await rpcHttp(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, init.session, fetchFn).catch(() => undefined)
  const list = await rpcHttp(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, init.session, fetchFn)
  if (isPlainObject(list.json) && list.json.error) throw new Error(errorMessage(list.json.error))
  const result = isPlainObject(list.json) && isPlainObject(list.json.result) ? list.json.result : undefined
  return normaliseTools(result?.tools)
}

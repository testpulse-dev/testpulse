import { readFile, stat } from 'fs/promises'
import yaml from 'js-yaml'

const MAX_OPENAPI_BYTES = 10 * 1024 * 1024
const MAX_SPEC_SCHEMA_VISITS = 25_000
const MAX_CONSTRAINTS_PER_OP = 200
const MAX_OPERATIONS = 2_000
const VERBS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'trace']

export interface OpenApiTarget {
  verb: string
  path: string
  /** Original path template from the spec, e.g. `/orders/{orderId}`. */
  rawPath?: string
  /** 1-based line number of this operation (or its path entry) in the OpenAPI spec file. */
  line?: number
  operationId?: string
  summary?: string
  domain?: string
  /** Path prefix from servers[0].url (e.g. /api/v1); tests may include it. */
  basePath?: string
  /** Operation requires authentication (op-level `security` overrides global; `[]` = public). */
  secured?: boolean
  /** Declared response status codes, e.g. ['200','401','403']. */
  responseCodes?: string[]
  /** Path contains an object identifier parameter (BOLA/IDOR surface). */
  hasObjectId?: boolean
  /** Request inputs with validation constraints (required/format/maxLength/enum/min/max/pattern). */
  constrainedInputs?: string[]
}

type Json = Record<string, any>

/** Whole-word identifier params only: {id}, {userId}, {order_id}, {uuid}, {slug}; not {provider} or {width}. */
function hasObjectIdParam(rawPath: string): boolean {
  return [...rawPath.matchAll(/\{([^}]+)\}/g)].some(m =>
    /(?:^|[_-])(id|uuid|guid|key|ref|slug)$/i.test(m[1]) || /[a-z0-9](Id|ID|Uuid|UUID|Guid|Key|Ref|Slug)$/.test(m[1])
  )
}

const FORBIDDEN_REF_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function decodePointerSegment(part: string): string {
  try {
    return decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~')
  } catch {
    return part.replace(/~1/g, '/').replace(/~0/g, '~')
  }
}

function deref(root: Json, node: Json | undefined, depth = 0, seen = new Set<string>()): Json | undefined {
  if (!node || typeof node !== 'object' || depth > 6) return node
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
    if (seen.has(node.$ref)) return undefined
    const nextSeen = new Set(seen)
    nextSeen.add(node.$ref)
    let cur: unknown = root
    for (const part of node.$ref.slice(2).split('/')) {
      const key = decodePointerSegment(part)
      if (FORBIDDEN_REF_KEYS.has(key) || cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) {
        return undefined
      }
      cur = (cur as Record<string, unknown>)[key]
    }
    if (cur == null || typeof cur !== 'object') return undefined
    const resolved = deref(root, cur as Json, depth + 1, nextSeen)
    if (!resolved) return undefined
    // OpenAPI 3.1 allows sibling keywords alongside `$ref`.
    const { $ref: _ignored, ...siblings } = node
    return Object.keys(siblings).length > 0 ? { ...resolved, ...siblings } : resolved
  }
  return node
}

const CONSTRAINT_KEYS = ['format', 'maxLength', 'minLength', 'enum', 'minimum', 'maximum', 'pattern', 'maxItems', 'minItems']

function schemaConstraints(
  root: Json,
  schema: Json | undefined,
  name: string,
  out: Set<string>,
  budget: { visits: number },
  depth = 0,
  visited = new Map<object, Set<string>>()
): void {
  if (budget.visits >= MAX_SPEC_SCHEMA_VISITS || out.size >= MAX_CONSTRAINTS_PER_OP) return
  budget.visits++
  const sc = deref(root, schema)
  if (!sc || typeof sc !== 'object' || depth > 6) return
  let seenNames = visited.get(sc)
  if (seenNames?.has(name)) return
  if (!seenNames) {
    seenNames = new Set<string>()
    visited.set(sc, seenNames)
  }
  seenNames.add(name)

  if (CONSTRAINT_KEYS.some(k => sc[k] !== undefined) && out.size < MAX_CONSTRAINTS_PER_OP) {
    out.add(name)
  }
  for (const comb of ['allOf', 'oneOf', 'anyOf'] as const) {
    if (Array.isArray(sc[comb])) {
      for (const sub of sc[comb]) {
        if (budget.visits >= MAX_SPEC_SCHEMA_VISITS || out.size >= MAX_CONSTRAINTS_PER_OP) return
        schemaConstraints(root, sub, name, out, budget, depth + 1, visited)
      }
    }
  }
  if (sc.properties && typeof sc.properties === 'object' && !Array.isArray(sc.properties)) {
    const required = new Set<string>(Array.isArray(sc.required) ? sc.required : [])
    for (const [prop, child] of Object.entries<Json>(sc.properties)) {
      if (budget.visits >= MAX_SPEC_SCHEMA_VISITS || out.size >= MAX_CONSTRAINTS_PER_OP) return
      const before = out.size
      schemaConstraints(root, child, `${name}.${prop}`, out, budget, depth + 1, visited)
      if (out.size === before && required.has(prop) && out.size < MAX_CONSTRAINTS_PER_OP) {
        out.add(`${name}.${prop}`)
      }
    }
  }
  if (sc.items && typeof sc.items === 'object') {
    if (budget.visits >= MAX_SPEC_SCHEMA_VISITS || out.size >= MAX_CONSTRAINTS_PER_OP) return
    schemaConstraints(root, sc.items, `${name}[]`, out, budget, depth + 1, visited)
  }
}

function constrainedInputsOf(root: Json, pathItem: Json, op: Json, budget: { visits: number }): string[] {
  if (budget.visits >= MAX_SPEC_SCHEMA_VISITS) return []
  const out = new Set<string>()
  for (const list of [pathItem.parameters, op.parameters]) {
    if (budget.visits >= MAX_SPEC_SCHEMA_VISITS || out.size >= MAX_CONSTRAINTS_PER_OP) break
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      if (budget.visits >= MAX_SPEC_SCHEMA_VISITS || out.size >= MAX_CONSTRAINTS_PER_OP) break
      budget.visits++
      const param = deref(root, raw)
      if (!param || typeof param !== 'object') continue
      // path params are always required by definition, so `required` only signals a constraint for other locations
      const before = out.size
      schemaConstraints(root, param.schema ?? param, `${param.in}:${param.name}`, out, budget)
      if (out.size === before && param.required && param.in !== 'path' && out.size < MAX_CONSTRAINTS_PER_OP) {
        out.add(`${param.in}:${param.name}`)
      }
    }
  }
  if (budget.visits < MAX_SPEC_SCHEMA_VISITS && out.size < MAX_CONSTRAINTS_PER_OP) {
    const body = deref(root, op.requestBody)
    const content = body?.content && typeof body.content === 'object' ? body.content as Json : undefined
    if (content) {
      const media = content['application/json'] ?? Object.values(content)[0]
      schemaConstraints(root, media?.schema, 'body', out, budget)
      if (body?.required && ![...out].some(o => o.startsWith('body')) && out.size < MAX_CONSTRAINTS_PER_OP) {
        out.add('body')
      }
    }
  }
  return [...out]
}

function expandBasePath(parsed: Json): string {
  try {
    const serverObj = Array.isArray(parsed.servers) ? parsed.servers[0] as Json | undefined : undefined
    if (serverObj && typeof serverObj.url === 'string') {
      const vars = serverObj.variables && typeof serverObj.variables === 'object' && !Array.isArray(serverObj.variables)
        ? serverObj.variables as Json
        : {}
      const expanded = serverObj.url.replace(/\{([^}]+)\}/g, (_m: string, name: string) => {
        const def = Object.hasOwn(vars, name) ? vars[name]?.default : undefined
        return typeof def === 'string' && def.length > 0 ? def : 'x'
      })
      return new URL(expanded, 'http://placeholder').pathname.replace(/\/+$/, '')
    }
    if (typeof parsed.basePath === 'string' && parsed.basePath.length > 0) {
      const normalized = parsed.basePath.replace(/\/+$/, '')
      return normalized && !normalized.startsWith('/') ? `/${normalized}` : normalized
    }
  } catch { /* relative or malformed server URL: no base path */ }
  return ''
}

function domainFromPath(p: string): string | undefined {
  const segs = p.split('/').filter(Boolean)
  for (const seg of segs) {
    if (seg.startsWith('{') || /^v\d+$/.test(seg) || seg === 'api') continue
    return seg
  }
  return undefined
}

function normalisePath(p: string): string {
  let out = p.replace(/\{[^}]+\}/g, ':id').replace(/\?.*$/, '').replace(/\/+/g, '/').replace(/(.)\/$/, '$1')
  if (!out.startsWith('/')) out = '/' + out
  return out
}

/** An empty security requirement object `{}` makes auth optional (anonymous access allowed). */
function isSecurityRequired(sec: unknown): boolean {
  if (!Array.isArray(sec) || sec.length === 0) return false
  return !sec.some(r => r != null && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).length === 0)
}

/**
 * Best-effort 1-based line lookup for each (rawPath, verb) in raw YAML or JSON OpenAPI text.
 * Keeps zero extra dependencies while giving SARIF accurate file locations.
 */
function locateOperations(raw: string, isJson: boolean): Map<string, number> {
  const lines = raw.split(/\r?\n/)
  const out = new Map<string, number>()

  let inPaths = false
  let pathsIndent = -1
  let currentPath: string | null = null
  let currentPathIndent = -1
  let verbIndent = -1
  let currentPathLine = 1

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.search(/\S/)

    if (isJson) {
      if (!inPaths) {
        if (/^"paths"\s*:\s*\{/.test(trimmed)) {
          inPaths = true
          pathsIndent = indent
        }
        continue
      }
      if (indent <= pathsIndent && trimmed.startsWith('}')) {
        inPaths = false
        continue
      }
      const pathMatch = /^"(\/[^"]*)"\s*:\s*\{/.exec(trimmed)
      if (pathMatch) {
        currentPath = pathMatch[1]
        currentPathIndent = indent
        currentPathLine = i + 1
        out.set(`PATH::${currentPath}`, currentPathLine)
        continue
      }
      if (currentPath) {
        if (indent <= currentPathIndent && trimmed.startsWith('}')) {
          currentPath = null
          continue
        }
        const verbMatch = /^"(get|post|put|delete|patch|head|options|trace)"\s*:\s*\{/i.exec(trimmed)
        if (verbMatch && indent > currentPathIndent) {
          out.set(`${verbMatch[1].toUpperCase()} ${currentPath}`, i + 1)
        }
      }
    } else {
      if (!inPaths) {
        if (indent === 0 && /^paths\s*:/.test(trimmed)) {
          inPaths = true
          pathsIndent = indent
        }
        continue
      }
      if (indent <= pathsIndent && !trimmed.startsWith('-')) {
        inPaths = false
        currentPath = null
        verbIndent = -1
        continue
      }
      const pathMatch = /^(?:['"]([^'"]+)['"]|(\/\S*))\s*:/.exec(trimmed)
      if (pathMatch && (currentPath === null || indent <= currentPathIndent)) {
        const matchedPath = pathMatch[1] ?? pathMatch[2]
        if (matchedPath.startsWith('/')) {
          currentPath = matchedPath
          currentPathIndent = indent
          verbIndent = -1
          currentPathLine = i + 1
          out.set(`PATH::${currentPath}`, currentPathLine)
          continue
        }
      }
      if (currentPath && indent > currentPathIndent && !trimmed.startsWith('-')) {
        if (verbIndent === -1) verbIndent = indent
        if (indent === verbIndent) {
          const verbMatch = /^(?:['"])?(get|post|put|delete|patch|head|options|trace)(?:['"])?\s*:/i.exec(trimmed)
          if (verbMatch) {
            const key = `${verbMatch[1].toUpperCase()} ${currentPath}`
            if (!out.has(key)) out.set(key, i + 1)
          }
        }
      }
    }
  }

  return out
}

export function parseOpenApiContent(raw: string, isJson: boolean): OpenApiTarget[] {
  if (Buffer.byteLength(raw, 'utf8') > MAX_OPENAPI_BYTES) {
    throw new Error(`OpenAPI spec exceeds ${MAX_OPENAPI_BYTES} byte limit`)
  }
  const loaded = (isJson ? JSON.parse(raw) : yaml.load(raw)) as unknown
  if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) return []
  const parsed = loaded as Json
  const locations = locateOperations(raw, isJson)

  const targets: OpenApiTarget[] = []
  const schemaBudget = { visits: 0 }
  const basePath = expandBasePath(parsed)
  const paths = parsed.paths && typeof parsed.paths === 'object' && !Array.isArray(parsed.paths) ? parsed.paths : {}
  const globalSecurity = isSecurityRequired(parsed.security)

  for (const [rawPath, methodsRaw] of Object.entries(paths)) {
    if (targets.length >= MAX_OPERATIONS) break
    const pathItem = deref(parsed, methodsRaw as Json)
    if (!pathItem || typeof pathItem !== 'object' || Array.isArray(pathItem)) continue
    const normalisedPath = normalisePath(rawPath)
    for (const [verb, opRaw] of Object.entries<unknown>(pathItem)) {
      if (targets.length >= MAX_OPERATIONS) break
      if (!VERBS.includes(verb.toLowerCase())) continue
      const op = deref(parsed, opRaw && typeof opRaw === 'object' && !Array.isArray(opRaw) ? opRaw as Json : undefined) ?? {}
      const secured = Array.isArray(op.security) ? isSecurityRequired(op.security) : globalSecurity
      const tagDomain = Array.isArray(op.tags) && op.tags.length > 0 ? op.tags[0] : undefined
      const responses = op.responses && typeof op.responses === 'object' && !Array.isArray(op.responses) ? op.responses : {}
      const upperVerb = verb.toUpperCase()
      const line = locations.get(`${upperVerb} ${rawPath}`) ?? locations.get(`PATH::${rawPath}`) ?? 1
      targets.push({
        verb: upperVerb,
        path: normalisedPath,
        rawPath,
        line,
        operationId: op.operationId,
        summary: op.summary,
        domain: tagDomain ?? domainFromPath(normalisedPath),
        secured,
        basePath,
        responseCodes: Object.keys(responses),
        hasObjectId: hasObjectIdParam(rawPath),
        constrainedInputs: constrainedInputsOf(parsed, pathItem, op, schemaBudget)
      })
    }
  }

  return targets
}

export async function parseOpenApiFile(filePath: string): Promise<OpenApiTarget[]> {
  const st = await stat(filePath)
  if (st.size > MAX_OPENAPI_BYTES) {
    throw new Error(`OpenAPI spec ${filePath} exceeds ${MAX_OPENAPI_BYTES} byte limit`)
  }
  const raw = await readFile(filePath, 'utf-8')
  return parseOpenApiContent(raw, filePath.endsWith('.json'))
}

function targetSecuritySignature(t: OpenApiTarget): string {
  const codes = [...(t.responseCodes ?? [])].sort().join(',')
  const inputs = [...(t.constrainedInputs ?? [])].sort().join(',')
  return `${Boolean(t.secured)}|${Boolean(t.hasObjectId)}|${codes}|${inputs}`
}

/**
 * Returns operations in `current` that were added or whose security surface changed
 * (auth requirement, object ID param, response codes, or constrained inputs) compared to `base`.
 */
export function diffOpenApiTargets(current: OpenApiTarget[], base: OpenApiTarget[]): OpenApiTarget[] {
  const baseByKey = new Map<string, string>()
  for (const t of base) {
    baseByKey.set(`${t.verb} ${t.path}`, targetSecuritySignature(t))
  }
  return current.filter(t => {
    const key = `${t.verb} ${t.path}`
    const prev = baseByKey.get(key)
    return prev === undefined || prev !== targetSecuritySignature(t)
  })
}

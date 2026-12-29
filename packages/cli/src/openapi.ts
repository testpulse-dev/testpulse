import { readFile, stat } from 'fs/promises'
import yaml from 'js-yaml'

const MAX_OPENAPI_BYTES = 10 * 1024 * 1024
const MAX_SCHEMA_VISITS = 5_000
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
  out: string[],
  depth = 0,
  visited = new Map<object, Set<string>>(),
  budget = { visits: 0 }
): void {
  if (budget.visits >= MAX_SCHEMA_VISITS) return
  const sc = deref(root, schema)
  if (!sc || typeof sc !== 'object' || depth > 6) return
  let seenNames = visited.get(sc)
  if (seenNames?.has(name)) return
  if (!seenNames) {
    seenNames = new Set<string>()
    visited.set(sc, seenNames)
  }
  seenNames.add(name)
  budget.visits++

  if (CONSTRAINT_KEYS.some(k => sc[k] !== undefined)) out.push(name)
  for (const comb of ['allOf', 'oneOf', 'anyOf'] as const) {
    if (Array.isArray(sc[comb])) {
      for (const sub of sc[comb]) {
        if (budget.visits >= MAX_SCHEMA_VISITS) return
        schemaConstraints(root, sub, name, out, depth + 1, visited, budget)
      }
    }
  }
  if (sc.properties && typeof sc.properties === 'object' && !Array.isArray(sc.properties)) {
    const required = new Set<string>(Array.isArray(sc.required) ? sc.required : [])
    for (const [prop, child] of Object.entries<Json>(sc.properties)) {
      if (budget.visits >= MAX_SCHEMA_VISITS) return
      const before = out.length
      schemaConstraints(root, child, `${name}.${prop}`, out, depth + 1, visited, budget)
      if (out.length === before && required.has(prop)) out.push(`${name}.${prop}`)
    }
  }
  if (sc.items && typeof sc.items === 'object') schemaConstraints(root, sc.items, `${name}[]`, out, depth + 1, visited, budget)
}

function constrainedInputsOf(root: Json, pathItem: Json, op: Json): string[] {
  const out: string[] = []
  const params = [
    ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(op.parameters) ? op.parameters : [])
  ]
  for (const raw of params) {
    const param = deref(root, raw)
    if (!param) continue
    // path params are always required by definition, so `required` only signals a constraint for other locations
    const before = out.length
    schemaConstraints(root, param.schema ?? param, `${param.in}:${param.name}`, out)
    if (out.length === before && param.required && param.in !== 'path') out.push(`${param.in}:${param.name}`)
  }
  const body = deref(root, op.requestBody)
  const content = body?.content && typeof body.content === 'object' ? body.content as Json : undefined
  if (content) {
    const media = content['application/json'] ?? Object.values(content)[0]
    schemaConstraints(root, media?.schema, 'body', out)
    if (body?.required && out.every(o => !o.startsWith('body'))) out.push('body')
  }
  return [...new Set(out)]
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
  const loaded = (isJson ? JSON.parse(raw) : yaml.load(raw)) as unknown
  if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) return []
  const parsed = loaded as Json
  const locations = locateOperations(raw, isJson)

  const targets: OpenApiTarget[] = []
  const basePath = expandBasePath(parsed)
  const paths = parsed.paths && typeof parsed.paths === 'object' && !Array.isArray(parsed.paths) ? parsed.paths : {}
  const globalSecurity = isSecurityRequired(parsed.security)

  for (const [rawPath, methodsRaw] of Object.entries(paths)) {
    const pathItem = deref(parsed, methodsRaw as Json)
    if (!pathItem || typeof pathItem !== 'object' || Array.isArray(pathItem)) continue
    const normalisedPath = normalisePath(rawPath)
    for (const [verb, opRaw] of Object.entries<unknown>(pathItem)) {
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
        constrainedInputs: constrainedInputsOf(parsed, pathItem, op)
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

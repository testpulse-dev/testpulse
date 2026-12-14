import { readFile } from 'fs/promises'
import yaml from 'js-yaml'

const VERBS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'trace']

export interface OpenApiTarget {
  verb: string
  path: string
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

/** Whole-word identifier params only: {id}, {userId}, {order_id}, {uuid}; not {provider} or {width}. */
function hasObjectIdParam(rawPath: string): boolean {
  return [...rawPath.matchAll(/\{([^}]+)\}/g)].some(m =>
    /^(id|uuid|guid)$/i.test(m[1]) || /([a-z0-9](Id|ID|Uuid|UUID|Guid|Key|Ref)$)|[_-](id|uuid|key|ref)$/.test(m[1])
  )
}

const FORBIDDEN_REF_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function deref(root: Json, node: Json | undefined, depth = 0): Json | undefined {
  if (!node || typeof node !== 'object' || depth > 6) return node
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
    let cur: unknown = root
    for (const part of node.$ref.slice(2).split('/')) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
      if (FORBIDDEN_REF_KEYS.has(key) || cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) {
        return undefined
      }
      cur = (cur as Record<string, unknown>)[key]
    }
    return cur != null && typeof cur === 'object' ? deref(root, cur as Json, depth + 1) : undefined
  }
  return node
}

const CONSTRAINT_KEYS = ['format', 'maxLength', 'minLength', 'enum', 'minimum', 'maximum', 'pattern', 'maxItems', 'minItems']

function schemaConstraints(root: Json, schema: Json | undefined, name: string, out: string[], depth = 0): void {
  const sc = deref(root, schema)
  if (!sc || typeof sc !== 'object' || depth > 4) return
  if (CONSTRAINT_KEYS.some(k => sc[k] !== undefined)) out.push(name)
  if (sc.properties && typeof sc.properties === 'object' && !Array.isArray(sc.properties)) {
    const required = new Set<string>(Array.isArray(sc.required) ? sc.required : [])
    for (const [prop, child] of Object.entries<Json>(sc.properties)) {
      const before = out.length
      schemaConstraints(root, child, `${name}.${prop}`, out, depth + 1)
      if (out.length === before && required.has(prop)) out.push(`${name}.${prop}`)
    }
  }
  if (sc.items && typeof sc.items === 'object') schemaConstraints(root, sc.items, `${name}[]`, out, depth + 1)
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
    schemaConstraints(root, param.schema, `${param.in}:${param.name}`, out)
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

export async function parseOpenApiFile(filePath: string): Promise<OpenApiTarget[]> {
  const raw = await readFile(filePath, 'utf-8')
  const loaded = (filePath.endsWith('.json') ? JSON.parse(raw) : yaml.load(raw)) as unknown
  if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) return []
  const parsed = loaded as Json

  const targets: OpenApiTarget[] = []
  let basePath = ''
  try {
    const server = Array.isArray(parsed.servers) ? parsed.servers[0]?.url : undefined
    if (typeof server === 'string') basePath = new URL(server.replace(/\{[^}]+\}/g, 'x'), 'http://placeholder').pathname.replace(/\/+$/, '')
  } catch { /* relative or templated server URL: no base path */ }
  const paths = parsed.paths && typeof parsed.paths === 'object' && !Array.isArray(parsed.paths) ? parsed.paths : {}
  const globalSecurity = isSecurityRequired(parsed.security)

  for (const [rawPath, methods] of Object.entries(paths)) {
    if (!methods || typeof methods !== 'object' || Array.isArray(methods)) continue
    const normalisedPath = normalisePath(rawPath)
    for (const [verb, opRaw] of Object.entries<unknown>(methods as Record<string, unknown>)) {
      if (!VERBS.includes(verb.toLowerCase())) continue
      const op = (opRaw && typeof opRaw === 'object' && !Array.isArray(opRaw) ? opRaw : {}) as Json
      const secured = Array.isArray(op.security) ? isSecurityRequired(op.security) : globalSecurity
      const tagDomain = Array.isArray(op.tags) && op.tags.length > 0 ? op.tags[0] : undefined
      const responses = op.responses && typeof op.responses === 'object' && !Array.isArray(op.responses) ? op.responses : {}
      targets.push({
        verb: verb.toUpperCase(),
        path: normalisedPath,
        operationId: op.operationId,
        summary: op.summary,
        domain: tagDomain ?? domainFromPath(normalisedPath),
        secured,
        basePath,
        responseCodes: Object.keys(responses),
        hasObjectId: hasObjectIdParam(rawPath),
        constrainedInputs: constrainedInputsOf(parsed, methods as Json, op)
      })
    }
  }

  return targets
}

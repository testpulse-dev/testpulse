import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { EndpointCoverage } from '../types.js'
import { classifyOutcome } from '../security/classify.js'
import { isJsxFile } from './jsx.js'
import { getTestCallback } from './playwright-model.js'
import {
  type CollectedAssert,
  SET_CONTAIN_MATCHERS,
  extractCallContext,
  matchCallStatus,
} from './http-status-match.js'
import {
  type BoundCallVar,
  type BoundStatusVar,
  buildParentMap,
  containsNode,
  createVarScopeTracker,
  getPropertyNode,
  getStringProp,
  getTestTitle,
  sliceRange,
  unwrapExpectChain,
  unwrapTs,
  urlFromArg,
  walkActiveTests,
} from './ts-ast-utils.js'

const HTTP_VERB_MAP: Record<string, string> = {
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  delete: 'DELETE',
  del: 'DELETE',
  patch: 'PATCH',
  head: 'HEAD',
}
const SUPERTEST_CHAIN_META = new Set(['set', 'auth', 'send', 'query', 'attach', 'field', 'type', 'accept'])

export interface HttpBindings {
  supertestNames: Set<string>
  supertestAgents: Set<string>
  axiosNames: Set<string>
  axiosInstances: Set<string>
  kyNames: Set<string>
  kyInstances: Set<string>
  instanceBasePaths: Map<string, string>
}

export interface SupertestExpectInfo {
  status: number | null
  hasBodyExpect: boolean
  isSuccessStatus: boolean
  isErrorStatus: boolean
  line: number
}

interface CatchScope {
  varName: string
  handlerBody: TSESTree.BlockStatement
}

interface PendingCall {
  kind: 'supertest' | 'fetch' | 'axios' | 'ky'
  node: TSESTree.CallExpression
  topNode: TSESTree.CallExpression
  verb: string
  url: string
  boundVar: BoundCallVar | null
  statusVars: BoundStatusVar[]
  catchScope: CatchScope | null
  optionsText: string
  chainedStatus: number | null
  line: number
}

function normalizeBasePath(raw: string | null): string | null {
  if (!raw) return null
  let pathPart = raw.trim()
  if (/^https?:\/\//i.test(pathPart)) {
    const afterScheme = pathPart.replace(/^https?:\/\//i, '')
    const slashIdx = afterScheme.indexOf('/')
    if (slashIdx === -1) return null
    pathPart = afterScheme.slice(slashIdx)
  }
  pathPart = pathPart.split(/[?#]/, 1)[0]
  if (!pathPart.startsWith('/')) return null
  const trimmed = pathPart.replace(/\/+$/, '')
  return trimmed.length > 0 ? trimmed : null
}

function isSupertestRootName(name: string, bindings: HttpBindings): boolean {
  return bindings.supertestNames.has(name) || name === 'request' || name === 'supertest'
}

function isSupertestFactoryCall(node: TSESTree.Node, bindings: HttpBindings): boolean {
  const u = unwrapTs(node)
  if (u.type !== 'CallExpression' || u.arguments.length === 0 || u.arguments.length > 2) return false
  return u.callee.type === 'Identifier' && isSupertestRootName(u.callee.name, bindings)
}

function isSupertestAgentCall(node: TSESTree.Node, bindings: HttpBindings): boolean {
  const u = unwrapTs(node)
  return (
    u.type === 'CallExpression' &&
    u.callee.type === 'MemberExpression' &&
    u.callee.object.type === 'Identifier' &&
    u.callee.property.type === 'Identifier' &&
    u.callee.property.name === 'agent' &&
    isSupertestRootName(u.callee.object.name, bindings)
  )
}

function registerPackageRequire(varName: string, rawInit: TSESTree.Node, bindings: HttpBindings): void {
  const init = unwrapTs(rawInit)
  if (init.type !== 'CallExpression' || init.callee.type !== 'Identifier' || init.callee.name !== 'require') return
  const arg0 = init.arguments[0]
  if (arg0?.type !== 'Literal' || typeof arg0.value !== 'string') return
  if (arg0.value === 'supertest') bindings.supertestNames.add(varName)
  if (arg0.value === 'axios') bindings.axiosNames.add(varName)
  if (arg0.value === 'ky') bindings.kyNames.add(varName)
}

function registerClientBinding(varName: string, rawInit: TSESTree.Node, bindings: HttpBindings): void {
  const init = unwrapTs(rawInit)
  if (init.type !== 'CallExpression') return

  // const agent = request.agent(app) / agent = request.agent(app)
  if (isSupertestAgentCall(init, bindings)) {
    bindings.supertestAgents.add(varName)
    return
  }

  // const api = request(app) / api = request(app)
  if (isSupertestFactoryCall(init, bindings)) {
    bindings.supertestAgents.add(varName)
    return
  }

  // const api = axios.create({ baseURL: '...' }) / ky.create({ prefixUrl: '...' })
  if (
    init.callee.type === 'MemberExpression' &&
    init.callee.object.type === 'Identifier' &&
    init.callee.property.type === 'Identifier' &&
    init.callee.property.name === 'create'
  ) {
    const root = init.callee.object.name
    const arg0 = init.arguments[0] ? unwrapTs(init.arguments[0] as TSESTree.Node) : undefined
    if (bindings.axiosNames.has(root)) {
      bindings.axiosInstances.add(varName)
      if (arg0?.type === 'ObjectExpression') {
        const baseNode = getPropertyNode(arg0, 'baseURL') ?? getPropertyNode(arg0, 'baseUrl')
        const basePath = normalizeBasePath(urlFromArg(baseNode ?? undefined))
        if (basePath) bindings.instanceBasePaths.set(varName, basePath)
      }
    } else if (bindings.kyNames.has(root)) {
      bindings.kyInstances.add(varName)
      if (arg0?.type === 'ObjectExpression') {
        const prefixNode = getPropertyNode(arg0, 'prefixUrl')
        const basePath = normalizeBasePath(urlFromArg(prefixNode ?? undefined))
        if (basePath) bindings.instanceBasePaths.set(varName, basePath)
      }
    }
  }
}

export function collectHttpBindings(ast: TSESTree.Program): HttpBindings {
  const bindings: HttpBindings = {
    supertestNames: new Set(),
    supertestAgents: new Set(),
    axiosNames: new Set(['axios']),
    axiosInstances: new Set(),
    kyNames: new Set(['ky']),
    kyInstances: new Set(),
    instanceBasePaths: new Map()
  }

  // Pass 1: imports and require(...) bindings so beforeAll/beforeEach assignments resolve regardless of order
  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type === 'ImportDeclaration' && typeof node.source.value === 'string') {
        const pkg = node.source.value
        for (const spec of node.specifiers) {
          const local = spec.local.name
          if (pkg === 'supertest') bindings.supertestNames.add(local)
          if (pkg === 'axios') bindings.axiosNames.add(local)
          if (pkg === 'ky') bindings.kyNames.add(local)
        }
      } else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        registerPackageRequire(node.id.name, node.init, bindings)
      } else if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left.type === 'Identifier') {
        registerPackageRequire(node.left.name, node.right, bindings)
      }
    }
  })

  // Pass 2: client factory initializations (declarations and beforeAll/beforeEach assignments)
  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        registerClientBinding(node.id.name, node.init, bindings)
      } else if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left.type === 'Identifier') {
        registerClientBinding(node.left.name, node.right, bindings)
      }
    }
  })

  return bindings
}

function isFetchCallee(callee: TSESTree.Node): boolean {
  if (callee.type === 'Identifier' && callee.name === 'fetch') return true
  if (
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'globalThis' || callee.object.name === 'window' || callee.object.name === 'self') &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'fetch'
  ) {
    return true
  }
  return false
}

/** Strip comments and strings for malformed-syntax fallback in `hasHttpApiCall`. */
function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``')
}

/**
 * Detect whether a TS/JS test file makes real HTTP API calls (supertest, fetch, axios, ky).
 * Uses AST CallExpression inspection so comments, string literals, and test titles never trigger false positives.
 */
export function hasHttpApiCall(source: string): boolean {
  let ast: TSESTree.Program | null = null
  for (const jsx of [false, true]) {
    try {
      ast = parse(source, { loc: false, range: false, jsx })
      break
    } catch { /* retry with jsx or fall back */ }
  }

  if (!ast) {
    const stripped = stripCommentsAndStrings(source)
    return /\bfetch\s{0,20}\(|\baxios\s{0,20}(?:\.\s{0,20}(?:get|post|put|patch|delete|head|request|create))?\s{0,20}\(|\bky\s{0,20}(?:\.\s{0,20}(?:get|post|put|patch|delete|head|create))?\s{0,20}\(|\b(?:request|supertest)\s{0,20}\.\s{0,20}agent\s{0,20}\(|\b(?:request|supertest)\s{0,20}\([^)\r\n]{1,200}\)\s{0,20}\.\s{0,20}(?:get|post|put|patch|delete|del|head)\s{0,20}\(/.test(stripped)
  }

  const bindings = collectHttpBindings(ast)
  let found = false

  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (found || node.type !== 'CallExpression') return
      const callee = node.callee

      // fetch(url, init?)
      if (isFetchCallee(callee) && node.arguments.length >= 1) {
        found = true
        return
      }

      // request.agent(app) / supertest.agent(app)
      if (isSupertestAgentCall(node, bindings)) {
        found = true
        return
      }

      // axios(...) / api(...) / ky(...)
      if (callee.type === 'Identifier') {
        const name = callee.name
        if (bindings.axiosInstances.has(name) || bindings.kyInstances.has(name)) {
          if (node.arguments.length >= 1) { found = true; return }
        }
        if (bindings.axiosNames.has(name) && node.arguments.length >= 1) {
          const arg0 = node.arguments[0]
          if (arg0.type === 'ObjectExpression' || arg0.type === 'Literal' || arg0.type === 'TemplateLiteral') {
            found = true
            return
          }
        }
        if (bindings.kyNames.has(name) && node.arguments.length >= 1) {
          const arg0 = node.arguments[0]
          if (arg0.type === 'Literal' || arg0.type === 'TemplateLiteral' || arg0.type === 'BinaryExpression') {
            found = true
            return
          }
        }
      }

      // Member calls: request(app).get(...), agent.get(...), api.del(...), axios.get(...), axios.create(...), ky.get(...), ky.create(...)
      if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
        const prop = callee.property.name
        const obj = callee.object

        if (prop in HTTP_VERB_MAP) {
          if (isSupertestFactoryCall(obj, bindings)) { found = true; return }
          if (obj.type === 'Identifier' && bindings.supertestAgents.has(obj.name)) { found = true; return }
          if (
            obj.type === 'Identifier' &&
            (bindings.axiosNames.has(obj.name) ||
              bindings.axiosInstances.has(obj.name) ||
              bindings.kyNames.has(obj.name) ||
              bindings.kyInstances.has(obj.name))
          ) {
            found = true
            return
          }
        }

        if (
          (prop === 'request' || prop === 'create') &&
          obj.type === 'Identifier' &&
          (bindings.axiosNames.has(obj.name) ||
            bindings.axiosInstances.has(obj.name) ||
            bindings.kyNames.has(obj.name) ||
            bindings.kyInstances.has(obj.name))
        ) {
          found = true
        }
      }
    }
  })

  return found
}

function analyzeSupertestExpectCall(call: TSESTree.CallExpression): SupertestExpectInfo {
  const line = call.loc?.start.line ?? 0
  const arg0 = call.arguments[0] as TSESTree.Node | undefined
  const arg1 = call.arguments[1] as TSESTree.Node | undefined

  if (arg0?.type === 'Literal' && typeof arg0.value === 'number' && arg0.value >= 100 && arg0.value <= 599) {
    const code = arg0.value
    const hasCallbackArg = arg1?.type === 'Identifier' && /^(done|cb|next)$/i.test(arg1.name)
    const hasBodyExpect = Boolean(arg1 && !hasCallbackArg)
    return {
      status: code,
      hasBodyExpect,
      isSuccessStatus: code >= 200 && code < 300,
      isErrorStatus: code >= 400 && code < 600,
      line
    }
  }

  return {
    status: null,
    hasBodyExpect: call.arguments.length > 0,
    isSuccessStatus: false,
    isErrorStatus: false,
    line
  }
}

function joinBasePath(basePath: string | undefined, url: string): string {
  if (!basePath) return url
  if (/^https?:\/\//i.test(url) || url === basePath || url.startsWith(`${basePath}/`)) return url
  const cleanUrl = url.startsWith('/') ? url : `/${url}`
  return `${basePath}${cleanUrl}`
}

export function extractEndpointsFromTestBody(
  body: TSESTree.BlockStatement | TSESTree.Expression,
  testName: string,
  source: string,
  filePath: string,
  bindings: HttpBindings
): { endpoints: EndpointCoverage[]; supertestExpects: SupertestExpectInfo[]; statusAssertKeys: Set<string> } {
  const parents = buildParentMap(body as TSESTree.Node)
  const calls: PendingCall[] = []
  const supertestExpects: SupertestExpectInfo[] = []
  const asserts: CollectedAssert[] = []

  const pushCall = (
    kind: PendingCall['kind'],
    node: TSESTree.CallExpression,
    verb: string,
    url: string,
    optionsText: string,
    topNode: TSESTree.CallExpression = node,
    chainedStatus: number | null = null
  ) => {
    calls.push({
      kind,
      node,
      topNode,
      verb,
      url,
      boundVar: null,
      statusVars: [],
      catchScope: null,
      optionsText,
      chainedStatus,
      line: node.loc?.start.line ?? 0
    })
  }

  simpleTraverse(body as TSESTree.Node, {
    enter(inner) {
      if (inner.type !== 'CallExpression') return

      // 1) Collect expect(<subject>).matcher(args)
      if (inner.callee.type === 'MemberExpression' && inner.callee.property.type === 'Identifier') {
        const matcher = inner.callee.property.name
        const chain = unwrapExpectChain(inner.callee.object as TSESTree.Node)
        if (chain) {
          asserts.push({ node: inner, subject: chain.subject, matcher, args: inner.arguments as TSESTree.Node[], negated: chain.negated })
        }
      }

      // 2) Supertest: request(app).<verb>(url)... or agent/api.<verb>(url)...
      if (inner.callee.type === 'MemberExpression' && inner.callee.property.type === 'Identifier') {
        const prop = inner.callee.property.name
        const verb = HTTP_VERB_MAP[prop]
        const obj = inner.callee.object
        const isSupertestVerb =
          Boolean(verb) &&
          (isSupertestFactoryCall(obj, bindings) || (obj.type === 'Identifier' && bindings.supertestAgents.has(obj.name)))

        if (isSupertestVerb && verb) {
          const url = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
          if (url !== null) {
            let cur: TSESTree.CallExpression = inner
            let chainedStatus: number | null = null
            const metaChunks: string[] = []
            for (;;) {
              const p = parents.get(cur)
              if (p?.type !== 'MemberExpression' || p.object !== cur) break
              const gp = parents.get(p)
              if (gp?.type !== 'CallExpression' || gp.callee !== p) break
              cur = gp
              if (p.property.type === 'Identifier') {
                const chainMethod = p.property.name
                if (chainMethod === 'expect') {
                  const info = analyzeSupertestExpectCall(cur)
                  supertestExpects.push(info)
                  if (info.status !== null && chainedStatus === null) chainedStatus = info.status
                } else if (SUPERTEST_CHAIN_META.has(chainMethod)) {
                  metaChunks.push(sliceRange(source, cur))
                }
              }
            }

            pushCall('supertest', inner, verb, url, metaChunks.join('\n'), cur, chainedStatus)
            return
          }
        }
      }

      // 3) fetch(url, init?)
      if (isFetchCallee(inner.callee)) {
        const url = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
        if (url !== null) {
          const initArg = inner.arguments[1] as TSESTree.Node | undefined
          const method = initArg?.type === 'ObjectExpression' ? getStringProp(initArg, 'method') : null
          pushCall('fetch', inner, (method ?? 'GET').toUpperCase(), url, sliceRange(source, initArg))
          return
        }
      }

      // 4) axios.<verb>(url, ...) / axios.request(cfg) / ky.<verb>(url, opts)
      if (inner.callee.type === 'MemberExpression' && inner.callee.property.type === 'Identifier') {
        const prop = inner.callee.property.name
        const obj = inner.callee.object
        if (obj.type === 'Identifier') {
          const isAxios = bindings.axiosNames.has(obj.name) || bindings.axiosInstances.has(obj.name)
          const isKy = bindings.kyNames.has(obj.name) || bindings.kyInstances.has(obj.name)
          if (isAxios || isKy) {
            const basePath = bindings.instanceBasePaths.get(obj.name)
            const verb = HTTP_VERB_MAP[prop]
            if (verb) {
              const rawUrl = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
              if (rawUrl !== null) {
                const restArgs = inner.arguments.slice(1).map(a => sliceRange(source, a)).join('\n')
                pushCall(isAxios ? 'axios' : 'ky', inner, verb, joinBasePath(basePath, rawUrl), restArgs)
                return
              }
            } else if (prop === 'request' && isAxios) {
              const cfg = inner.arguments[0] as TSESTree.Node | undefined
              if (cfg?.type === 'ObjectExpression') {
                const rawUrl = urlFromArg(getPropertyNode(cfg, 'url') ?? undefined)
                if (rawUrl !== null) {
                  const m = getStringProp(cfg, 'method')
                  pushCall('axios', inner, (m ?? 'GET').toUpperCase(), joinBasePath(basePath, rawUrl), sliceRange(source, cfg))
                  return
                }
              }
            }
          }
        }
      }

      // Direct call: axios({ method, url, ... }) / api({ method, url, ... }) / ky(url, opts?)
      if (inner.callee.type === 'Identifier') {
        const name = inner.callee.name
        const isAxios = bindings.axiosNames.has(name) || bindings.axiosInstances.has(name)
        const isKy = bindings.kyNames.has(name) || bindings.kyInstances.has(name)
        const basePath = bindings.instanceBasePaths.get(name)

        if (isAxios) {
          const arg0 = inner.arguments[0] as TSESTree.Node | undefined
          if (arg0?.type === 'ObjectExpression') {
            const rawUrl = urlFromArg(getPropertyNode(arg0, 'url') ?? undefined)
            if (rawUrl !== null) {
              const m = getStringProp(arg0, 'method')
              pushCall('axios', inner, (m ?? 'GET').toUpperCase(), joinBasePath(basePath, rawUrl), sliceRange(source, arg0))
              return
            }
          } else {
            const rawUrl = urlFromArg(arg0)
            if (rawUrl !== null) {
              const arg1 = inner.arguments[1] as TSESTree.Node | undefined
              const m = arg1?.type === 'ObjectExpression' ? getStringProp(arg1, 'method') : null
              pushCall('axios', inner, (m ?? 'GET').toUpperCase(), joinBasePath(basePath, rawUrl), sliceRange(source, arg1))
              return
            }
          }
        }

        if (isKy) {
          const rawUrl = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
          if (rawUrl !== null) {
            const arg1 = inner.arguments[1] as TSESTree.Node | undefined
            const m = arg1?.type === 'ObjectExpression' ? getStringProp(arg1, 'method') : null
            pushCall('ky', inner, (m ?? 'GET').toUpperCase(), joinBasePath(basePath, rawUrl), sliceRange(source, arg1))
          }
        }
      }
    }
  })

  // Link variable bindings, destructured/aliased status variables, and isolated try/catch(err) scopes
  const tracker = createVarScopeTracker(body as TSESTree.Node)
  for (const c of calls) {
    c.boundVar = tracker.resolveBoundVar(c.topNode, c.node)
    c.statusVars = tracker.resolveStatusVars(c.topNode, c.node, c.boundVar)
  }

  const tryStmts: TSESTree.TryStatement[] = []
  simpleTraverse(body as TSESTree.Node, {
    enter(inner) {
      if (inner.type === 'TryStatement' && inner.handler?.param?.type === 'Identifier' && inner.handler.body) {
        tryStmts.push(inner)
      }
    }
  })

  const callsByTry = new Map<TSESTree.TryStatement, PendingCall[]>()
  for (const c of calls) {
    let innermost: TSESTree.TryStatement | null = null
    for (const t of tryStmts) {
      if (!containsNode(t.block, c.node)) continue
      if (!innermost || containsNode(innermost.block, t.block)) innermost = t
    }
    if (innermost) {
      const group = callsByTry.get(innermost) ?? []
      group.push(c)
      callsByTry.set(innermost, group)
    }
  }
  for (const [t, group] of callsByTry) {
    if (group.length === 1 && t.handler?.param?.type === 'Identifier') {
      group[0].catchScope = { varName: t.handler.param.name, handlerBody: t.handler.body }
    }
  }

  const endpoints: EndpointCoverage[] = []
  for (const call of calls) {
    const status =
      call.chainedStatus ??
      matchCallStatus(call, asserts, tracker, source, {
        allowToBeOK: false,
        allowObjectMatchers: true,
        requireOkMethodCall: false,
      })

    const contextText = extractCallContext(call, body as TSESTree.Node, source, calls)
    const kinds = classifyOutcome({ status, scenarioName: testName, contextText })

    endpoints.push({
      verb: call.verb,
      path: call.url,
      file: filePath,
      line: call.line,
      scenarioName: testName,
      via: 'direct',
      kinds,
      status
    })
  }

  const statusAssertKeys = new Set<string>()
  const allStatusVars = calls.flatMap(c => c.statusVars)
  if (allStatusVars.length > 0) {
    for (const a of asserts) {
      if (!a.node.range) continue
      const subj = unwrapTs(a.subject)
      const arg0 = a.args[0] ? unwrapTs(a.args[0]) : undefined
      const matchesSubject =
        subj.type === 'Identifier' &&
        allStatusVars.some(sv => sv.varName === subj.name && tracker.isAssertionInWindow(sv, a.node))
      const matchesSetArg =
        !matchesSubject &&
        SET_CONTAIN_MATCHERS.has(a.matcher) &&
        arg0?.type === 'Identifier' &&
        allStatusVars.some(sv => sv.kind === 'status' && sv.varName === arg0.name && tracker.isAssertionInWindow(sv, a.node))
      if (matchesSubject || matchesSetArg) {
        statusAssertKeys.add(`${a.node.range[0]}:${a.node.range[1]}`)
      }
    }
  }

  return { endpoints, supertestExpects, statusAssertKeys }
}

/** Extract HTTP calls made via supertest, fetch, axios, or ky in Vitest/Jest tests. */
export function extractVitestEndpoints(source: string, filePath: string, preParsedAst?: TSESTree.Program): EndpointCoverage[] {
  let ast: TSESTree.Program
  if (preParsedAst) {
    ast = preParsedAst
  } else {
    try {
      ast = parse(source, { loc: true, range: true, jsx: isJsxFile(filePath) })
    } catch {
      return []
    }
  }

  const bindings = collectHttpBindings(ast)
  const out: EndpointCoverage[] = []

  walkActiveTests(ast, { includeSpecify: false }, callNode => {
    const testName = getTestTitle(callNode.arguments[0] as TSESTree.Node | undefined)
    const callback = getTestCallback(callNode)
    if (testName === null || !callback) return

    const { endpoints } = extractEndpointsFromTestBody(callback.body, testName, source, filePath, bindings)
    out.push(...endpoints)
  })

  return out
}

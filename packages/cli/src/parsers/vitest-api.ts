import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { EndpointCoverage, Issue } from '../types.js'
import { classifyOutcome } from '../security/classify.js'
import { noAssertion } from '../rules/no-assertion.js'
import { tautologicalAssertion } from '../rules/tautological-assertion.js'
import { swallowedError } from '../rules/swallowed-error.js'
import { commentedOutAssertion } from '../rules/commented-out-assertion.js'
import { weakAssertionOnly } from '../rules/weak-assertion-only.js'
import { nameBodyMismatch } from '../rules/name-body-mismatch.js'
import { vacuousLoopAssertion } from '../rules/vacuous-loop-assertion.js'
import { statusOnlySuccess } from '../rules/status-only-success.js'
import { happyPathOnly } from '../rules/happy-path-only.js'
import { broadStatusAssertion } from '../rules/broad-status-assertion.js'
import { extractTestCases, getTestCallback, type PlaywrightTestCase } from './playwright-model.js'
import { isJsxFile } from './jsx.js'

const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head'])
const TEST_MODIFIERS = new Set(['only', 'skip', 'fixme', 'fail', 'slow', 'concurrent'])
const STATUS_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual'])
const OBJECT_MATCHERS = new Set(['toMatchObject', 'toEqual', 'toStrictEqual'])
const SUPERTEST_CHAIN_META = new Set(['set', 'auth', 'send', 'query', 'attach', 'field', 'type', 'accept'])

function unwrapTs(node: TSESTree.Node): TSESTree.Node {
  let cur = node
  for (;;) {
    if (cur.type === 'ChainExpression') { cur = cur.expression; continue }
    if (cur.type === 'TSAsExpression' || cur.type === 'TSTypeAssertion' || cur.type === 'TSNonNullExpression') {
      cur = cur.expression
      continue
    }
    if (cur.type === 'AwaitExpression') { cur = cur.argument; continue }
    break
  }
  return cur
}

function getTestTitle(arg: TSESTree.Node | undefined): string | null {
  if (!arg) return null
  if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value
  if (arg.type === 'TemplateLiteral' && arg.expressions.length === 0) {
    return arg.quasis.map(q => q.value.cooked ?? '').join('')
  }
  return null
}

function isTestCall(node: TSESTree.CallExpression): boolean {
  const c = node.callee
  if (c.type === 'Identifier') return c.name === 'test' || c.name === 'it'
  if (
    c.type === 'MemberExpression' &&
    c.object.type === 'Identifier' &&
    (c.object.name === 'test' || c.object.name === 'it') &&
    c.property.type === 'Identifier' &&
    TEST_MODIFIERS.has(c.property.name)
  ) {
    return true
  }
  return false
}

function urlFromArg(arg: TSESTree.Node | undefined): string | null {
  if (!arg) return null
  const unwrapped = unwrapTs(arg)
  if (unwrapped.type === 'Literal' && typeof unwrapped.value === 'string') return unwrapped.value
  if (unwrapped.type === 'TemplateLiteral') {
    const leadingBase =
      unwrapped.expressions.length > 0 &&
      (unwrapped.quasis[0].value.cooked ?? '') === '' &&
      (unwrapped.quasis[1]?.value.cooked ?? '').startsWith('/')
    let out = ''
    unwrapped.quasis.forEach((q, i) => {
      out += q.value.cooked ?? ''
      if (i < unwrapped.expressions.length && !(leadingBase && i === 0)) out += ':id'
    })
    return out
  }
  if (unwrapped.type === 'BinaryExpression' && unwrapped.operator === '+') {
    const left = urlFromArg(unwrapped.left as TSESTree.Node)
    if (left === null) {
      const leftRef = unwrapTs(unwrapped.left as TSESTree.Node)
      const leftIsRef = leftRef.type === 'Identifier' || leftRef.type === 'MemberExpression'
      const right = unwrapTs(unwrapped.right as TSESTree.Node)
      if (leftIsRef && right.type === 'Literal' && typeof right.value === 'string' && right.value.startsWith('/')) {
        return right.value
      }
      return null
    }
    const right = unwrapTs(unwrapped.right as TSESTree.Node)
    const rightStr = right.type === 'Literal' && typeof right.value === 'string' ? right.value : ':id'
    return left + rightStr
  }
  return null
}

function getPropertyNode(obj: TSESTree.ObjectExpression, keyName: string): TSESTree.Node | null {
  for (const prop of obj.properties) {
    if (prop.type !== 'Property' || prop.computed) continue
    const key = prop.key
    const name =
      key.type === 'Identifier' ? key.name
      : key.type === 'Literal' && typeof key.value === 'string' ? key.value
      : null
    if (name === keyName) return prop.value as TSESTree.Node
  }
  return null
}

function getStringProp(obj: TSESTree.ObjectExpression, keyName: string): string | null {
  const val = getPropertyNode(obj, keyName)
  if (!val) return null
  const unwrapped = unwrapTs(val)
  return unwrapped.type === 'Literal' && typeof unwrapped.value === 'string' ? unwrapped.value : null
}

function getStatusFromObjectExpr(obj: TSESTree.ObjectExpression): number | null {
  const direct = getPropertyNode(obj, 'status') ?? getPropertyNode(obj, 'statusCode')
  if (direct) {
    const u = unwrapTs(direct)
    if (u.type === 'Literal' && typeof u.value === 'number' && u.value >= 100 && u.value <= 599) {
      return u.value
    }
  }
  const responseProp = getPropertyNode(obj, 'response')
  if (responseProp) {
    const u = unwrapTs(responseProp)
    if (u.type === 'ObjectExpression') return getStatusFromObjectExpr(u)
  }
  return null
}

interface HttpBindings {
  supertestNames: Set<string>
  supertestAgents: Set<string>
  axiosNames: Set<string>
  axiosInstances: Set<string>
  kyNames: Set<string>
  kyInstances: Set<string>
  instanceBasePaths: Map<string, string>
}

function collectHttpBindings(ast: TSESTree.Program): HttpBindings {
  const bindings: HttpBindings = {
    supertestNames: new Set(),
    supertestAgents: new Set(),
    axiosNames: new Set(['axios']),
    axiosInstances: new Set(),
    kyNames: new Set(['ky']),
    kyInstances: new Set(),
    instanceBasePaths: new Map()
  }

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
      }

      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        const varName = node.id.name
        const init = unwrapTs(node.init)
        if (init.type !== 'CallExpression') return

        // const request = require('supertest') | require('axios') | require('ky')
        if (init.callee.type === 'Identifier' && init.callee.name === 'require') {
          const arg0 = init.arguments[0]
          if (arg0?.type === 'Literal' && typeof arg0.value === 'string') {
            if (arg0.value === 'supertest') bindings.supertestNames.add(varName)
            if (arg0.value === 'axios') bindings.axiosNames.add(varName)
            if (arg0.value === 'ky') bindings.kyNames.add(varName)
          }
          return
        }

        // const agent = request.agent(app) / supertest.agent(app)
        if (
          init.callee.type === 'MemberExpression' &&
          init.callee.object.type === 'Identifier' &&
          init.callee.property.type === 'Identifier' &&
          init.callee.property.name === 'agent' &&
          (bindings.supertestNames.has(init.callee.object.name) ||
            init.callee.object.name === 'request' ||
            init.callee.object.name === 'supertest')
        ) {
          bindings.supertestAgents.add(varName)
          return
        }

        // const api = axios.create({ baseURL: '...' })
        if (
          init.callee.type === 'MemberExpression' &&
          init.callee.object.type === 'Identifier' &&
          init.callee.property.type === 'Identifier' &&
          init.callee.property.name === 'create'
        ) {
          const root = init.callee.object.name
          const arg0 = init.arguments[0]
          if (bindings.axiosNames.has(root)) {
            bindings.axiosInstances.add(varName)
            if (arg0?.type === 'ObjectExpression') {
              const base = getStringProp(arg0, 'baseURL') ?? getStringProp(arg0, 'baseUrl')
              if (base && base.startsWith('/')) bindings.instanceBasePaths.set(varName, base.replace(/\/+$/, ''))
            }
          } else if (bindings.kyNames.has(root)) {
            bindings.kyInstances.add(varName)
            if (arg0?.type === 'ObjectExpression') {
              const prefix = getStringProp(arg0, 'prefixUrl')
              if (prefix && prefix.startsWith('/')) bindings.instanceBasePaths.set(varName, prefix.replace(/\/+$/, ''))
            }
          }
        }
      }
    }
  })

  return bindings
}

function isSupertestFactoryCall(node: TSESTree.Node, bindings: HttpBindings): boolean {
  const u = unwrapTs(node)
  if (u.type !== 'CallExpression' || u.arguments.length === 0) return false
  if (u.callee.type === 'Identifier') {
    return (
      bindings.supertestNames.has(u.callee.name) ||
      u.callee.name === 'request' ||
      u.callee.name === 'supertest'
    )
  }
  return false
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
    return /\bfetch\s*\(|\baxios\s*(?:\.\s*(?:get|post|put|patch|delete|head|request|create))?\s*\(|\bky\s*(?:\.\s*(?:get|post|put|patch|delete|head|create))?\s*\(|\b(?:request|supertest)\s*\([^)]+\)\s*\.\s*(?:get|post|put|patch|delete|head)\s*\(/.test(stripped)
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

      // Member calls: request(app).get(...), agent.get(...), axios.get(...), axios.create(...), ky.get(...), ky.create(...)
      if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
        const prop = callee.property.name
        const obj = callee.object

        if (HTTP_VERBS.has(prop)) {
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

interface SupertestExpectInfo {
  status: number | null
  hasBodyExpect: boolean
  isSuccessStatus: boolean
  isErrorStatus: boolean
  line: number
}

interface PendingCall {
  kind: 'supertest' | 'fetch' | 'axios' | 'ky'
  node: TSESTree.CallExpression
  topNode: TSESTree.CallExpression
  verb: string
  url: string
  varName: string | null
  catchVarNames: Set<string>
  optionsText: string
  chainedStatus: number | null
  line: number
}

function buildParentMap(root: TSESTree.Node): WeakMap<TSESTree.Node, TSESTree.Node> {
  const parents = new WeakMap<TSESTree.Node, TSESTree.Node>()
  simpleTraverse(root, {
    enter(node, parent) {
      if (parent) parents.set(node, parent)
    }
  })
  return parents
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
  if (/^https?:\/\//i.test(url) || url.startsWith(basePath)) return url
  const cleanUrl = url.startsWith('/') ? url : `/${url}`
  return `${basePath}${cleanUrl}`
}

function contains(outer: TSESTree.Node, inner: TSESTree.Node): boolean {
  return Boolean(outer.range && inner.range && outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1])
}

function sliceRange(source: string, node: TSESTree.Node | undefined): string {
  return node?.range ? source.slice(node.range[0], node.range[1]) : ''
}

function extractEndpointsFromTestBody(
  body: TSESTree.BlockStatement,
  testName: string,
  source: string,
  filePath: string,
  bindings: HttpBindings
): { endpoints: EndpointCoverage[]; supertestExpects: SupertestExpectInfo[] } {
  const parents = buildParentMap(body as TSESTree.Node)
  const testSource = sliceRange(source, body)
  const calls: PendingCall[] = []
  const supertestExpects: SupertestExpectInfo[] = []
  const asserts: Array<{ subject: TSESTree.Node; matcher: string; args: TSESTree.Node[]; negated: boolean }> = []

  simpleTraverse(body as TSESTree.Node, {
    enter(inner) {
      if (inner.type !== 'CallExpression') return

      // 1) Collect expect(<subject>).matcher(args)
      if (inner.callee.type === 'MemberExpression' && inner.callee.property.type === 'Identifier') {
        const matcher = inner.callee.property.name
        let obj: TSESTree.Node = inner.callee.object as TSESTree.Node
        let negated = false
        while (obj.type === 'MemberExpression') {
          if (obj.property.type === 'Identifier' && obj.property.name === 'not') negated = true
          obj = obj.object as TSESTree.Node
        }
        if (obj.type === 'CallExpression' && obj.callee.type === 'Identifier' && obj.callee.name === 'expect' && obj.arguments[0]) {
          asserts.push({ subject: obj.arguments[0] as TSESTree.Node, matcher, args: inner.arguments as TSESTree.Node[], negated })
        }
      }

      // 2) Supertest: request(app).<verb>(url)... or agent.<verb>(url)...
      if (inner.callee.type === 'MemberExpression' && inner.callee.property.type === 'Identifier') {
        const prop = inner.callee.property.name
        const obj = inner.callee.object
        const isSupertestVerb =
          HTTP_VERBS.has(prop) &&
          (isSupertestFactoryCall(obj, bindings) || (obj.type === 'Identifier' && bindings.supertestAgents.has(obj.name)))

        if (isSupertestVerb) {
          const url = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
          if (url !== null) {
            let cur: TSESTree.CallExpression = inner
            let chainedStatus: number | null = null
            const metaChunks: string[] = []
            for (;;) {
              const p = parents.get(cur)
              if (!p || p.type !== 'MemberExpression' || p.object !== cur) break
              const gp = parents.get(p)
              if (!gp || gp.type !== 'CallExpression' || gp.callee !== p) break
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

            calls.push({
              kind: 'supertest',
              node: inner,
              topNode: cur,
              verb: prop.toUpperCase(),
              url,
              varName: null,
              catchVarNames: new Set(),
              optionsText: metaChunks.join('\n'),
              chainedStatus,
              line: inner.loc?.start.line ?? 0
            })
            return
          }
        }
      }

      // 3) fetch(url, init?)
      if (isFetchCallee(inner.callee)) {
        const url = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
        if (url !== null) {
          let verb = 'GET'
          const initArg = inner.arguments[1] as TSESTree.Node | undefined
          if (initArg?.type === 'ObjectExpression') {
            const m = getStringProp(initArg, 'method')
            if (m) verb = m.toUpperCase()
          }
          calls.push({
            kind: 'fetch',
            node: inner,
            topNode: inner,
            verb,
            url,
            varName: null,
            catchVarNames: new Set(),
            optionsText: sliceRange(source, initArg),
            chainedStatus: null,
            line: inner.loc?.start.line ?? 0
          })
          return
        }
      }

      // 4) axios.<verb>(url, ...) / axios.request(cfg) / axios(cfg) / ky.<verb>(url, opts) / ky(url, opts)
      if (inner.callee.type === 'MemberExpression' && inner.callee.property.type === 'Identifier') {
        const prop = inner.callee.property.name
        const obj = inner.callee.object
        if (obj.type === 'Identifier') {
          const isAxios = bindings.axiosNames.has(obj.name) || bindings.axiosInstances.has(obj.name)
          const isKy = bindings.kyNames.has(obj.name) || bindings.kyInstances.has(obj.name)
          if (isAxios || isKy) {
            const basePath = bindings.instanceBasePaths.get(obj.name)
            if (HTTP_VERBS.has(prop)) {
              const rawUrl = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
              if (rawUrl !== null) {
                const restArgs = inner.arguments.slice(1).map(a => sliceRange(source, a)).join('\n')
                calls.push({
                  kind: isAxios ? 'axios' : 'ky',
                  node: inner,
                  topNode: inner,
                  verb: prop.toUpperCase(),
                  url: joinBasePath(basePath, rawUrl),
                  varName: null,
                  catchVarNames: new Set(),
                  optionsText: restArgs,
                  chainedStatus: null,
                  line: inner.loc?.start.line ?? 0
                })
                return
              }
            } else if (prop === 'request' && isAxios) {
              const cfg = inner.arguments[0] as TSESTree.Node | undefined
              if (cfg?.type === 'ObjectExpression') {
                const rawUrl = urlFromArg(getPropertyNode(cfg, 'url') ?? undefined)
                if (rawUrl !== null) {
                  const m = getStringProp(cfg, 'method')
                  calls.push({
                    kind: 'axios',
                    node: inner,
                    topNode: inner,
                    verb: (m ?? 'GET').toUpperCase(),
                    url: joinBasePath(basePath, rawUrl),
                    varName: null,
                    catchVarNames: new Set(),
                    optionsText: sliceRange(source, cfg),
                    chainedStatus: null,
                    line: inner.loc?.start.line ?? 0
                  })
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
              calls.push({
                kind: 'axios',
                node: inner,
                topNode: inner,
                verb: (m ?? 'GET').toUpperCase(),
                url: joinBasePath(basePath, rawUrl),
                varName: null,
                catchVarNames: new Set(),
                optionsText: sliceRange(source, arg0),
                chainedStatus: null,
                line: inner.loc?.start.line ?? 0
              })
              return
            }
          } else {
            const rawUrl = urlFromArg(arg0)
            if (rawUrl !== null) {
              const arg1 = inner.arguments[1] as TSESTree.Node | undefined
              const m = arg1?.type === 'ObjectExpression' ? getStringProp(arg1, 'method') : null
              calls.push({
                kind: 'axios',
                node: inner,
                topNode: inner,
                verb: (m ?? 'GET').toUpperCase(),
                url: joinBasePath(basePath, rawUrl),
                varName: null,
                catchVarNames: new Set(),
                optionsText: sliceRange(source, arg1),
                chainedStatus: null,
                line: inner.loc?.start.line ?? 0
              })
              return
            }
          }
        }

        if (isKy) {
          const rawUrl = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
          if (rawUrl !== null) {
            const arg1 = inner.arguments[1] as TSESTree.Node | undefined
            const m = arg1?.type === 'ObjectExpression' ? getStringProp(arg1, 'method') : null
            calls.push({
              kind: 'ky',
              node: inner,
              topNode: inner,
              verb: (m ?? 'GET').toUpperCase(),
              url: joinBasePath(basePath, rawUrl),
              varName: null,
              catchVarNames: new Set(),
              optionsText: sliceRange(source, arg1),
              chainedStatus: null,
              line: inner.loc?.start.line ?? 0
            })
          }
        }
      }
    }
  })

  // Link variable bindings (`const res = await ...`) and `try { ... } catch (err)` error vars
  simpleTraverse(body as TSESTree.Node, {
    enter(inner) {
      if (inner.type === 'VariableDeclarator' && inner.id.type === 'Identifier' && inner.init) {
        const init = unwrapTs(inner.init)
        const match = calls.find(c => c.topNode === init || c.node === init)
        if (match) match.varName = inner.id.name
      }

      if (inner.type === 'TryStatement' && inner.handler?.param?.type === 'Identifier') {
        const errVar = inner.handler.param.name
        for (const c of calls) {
          if (contains(inner.block, c.node)) c.catchVarNames.add(errVar)
        }
      }
    }
  })

  const endpoints: EndpointCoverage[] = []
  for (const call of calls) {
    let status: number | null = call.chainedStatus

    if (status === null) {
      for (const a of asserts) {
        if (a.negated) continue
        const subjectText = sliceRange(source, a.subject)
        const tiedToDirect = contains(a.subject, call.topNode) || contains(a.subject, call.node)
        const tiedToVar = call.varName !== null && new RegExp(`\\b${call.varName}\\b`).test(subjectText)
        let tiedToCatch = false
        for (const cv of call.catchVarNames) {
          if (new RegExp(`\\b${cv}\\b`).test(subjectText)) { tiedToCatch = true; break }
        }
        if (!tiedToDirect && !tiedToVar && !tiedToCatch) continue

        const arg0 = a.args[0] ? unwrapTs(a.args[0]) : undefined
        if (STATUS_MATCHERS.has(a.matcher) && /status/i.test(subjectText) && arg0?.type === 'Literal' && typeof arg0.value === 'number') {
          status = arg0.value
          break
        }
        if (OBJECT_MATCHERS.has(a.matcher) && arg0?.type === 'ObjectExpression') {
          const nestedStatus = getStatusFromObjectExpr(arg0)
          if (nestedStatus !== null) {
            status = nestedStatus
            break
          }
        }
        if (
          /\bok\b/.test(subjectText) &&
          (a.matcher === 'toBeTruthy' || (a.matcher === 'toBe' && arg0?.type === 'Literal' && arg0.value === true))
        ) {
          status = status ?? 200
        }
      }
    }

    const kinds = classifyOutcome({
      status,
      scenarioName: testName,
      contextText: `${call.optionsText}\n${testSource}`
    })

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

  return { endpoints, supertestExpects }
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

  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type !== 'CallExpression' || !isTestCall(node)) return
      const testName = getTestTitle(node.arguments[0] as TSESTree.Node | undefined)
      const callback = getTestCallback(node)
      if (!testName || !callback) return

      const { endpoints } = extractEndpointsFromTestBody(callback.body, testName, source, filePath, bindings)
      out.push(...endpoints)
    }
  })

  return out
}

function augmentTestCaseForVitest(
  tc: PlaywrightTestCase,
  callbackBody: TSESTree.BlockStatement,
  supertestExpects: SupertestExpectInfo[],
  source: string
): void {
  // 1) Augment with Supertest .expect(...) assertions
  for (const ex of supertestExpects) {
    if (ex.isSuccessStatus) {
      tc.hasSuccessStatusAssertion = true
      tc.asserts.push({ matcher: 'toBe', subjectExpr: 'res.status', line: ex.line })
    }
    if (ex.isErrorStatus) {
      tc.hasErrorStatusAssertion = true
      tc.hasErrorPattern = true
      tc.asserts.push({ matcher: 'toBe', subjectExpr: 'res.status', line: ex.line })
    }
    if (ex.hasBodyExpect) {
      tc.asserts.push({ matcher: 'toEqual', subjectExpr: 'res.body', line: ex.line })
    }
  }

  // 2) Augment with fetch `expect(res.ok).toBe(true)` / `toBeTruthy()`, optional-chaining status checks (`err.response?.status`),
  //    and `.rejects.toMatchObject({ response: { status: 4xx } })`
  simpleTraverse(callbackBody as TSESTree.Node, {
    enter(inner) {
      if (
        inner.type !== 'CallExpression' ||
        inner.callee.type !== 'MemberExpression' ||
        inner.callee.property.type !== 'Identifier'
      ) return

      const matcher = inner.callee.property.name
      let obj: TSESTree.Node = inner.callee.object as TSESTree.Node
      let negated = false
      while (obj.type === 'MemberExpression') {
        if (obj.property.type === 'Identifier' && obj.property.name === 'not') negated = !negated
        obj = obj.object as TSESTree.Node
      }
      if (obj.type !== 'CallExpression' || obj.callee.type !== 'Identifier' || obj.callee.name !== 'expect' || !obj.arguments[0]) {
        return
      }
      if (negated) return

      const subjectText = sliceRange(source, obj.arguments[0] as TSESTree.Node)
      const arg0 = inner.arguments[0] ? unwrapTs(inner.arguments[0] as TSESTree.Node) : undefined
      const line = inner.loc?.start.line ?? 0

      if (/\bok\b/.test(subjectText) && (matcher === 'toBeTruthy' || (matcher === 'toBe' && arg0?.type === 'Literal' && arg0.value === true))) {
        tc.hasSuccessStatusAssertion = true
      }

      if (STATUS_MATCHERS.has(matcher) && /status/i.test(subjectText) && arg0?.type === 'Literal' && typeof arg0.value === 'number') {
        if (arg0.value >= 200 && arg0.value < 300) tc.hasSuccessStatusAssertion = true
        if (arg0.value >= 400 && arg0.value < 600) tc.hasErrorStatusAssertion = true
      }

      if (OBJECT_MATCHERS.has(matcher) && arg0?.type === 'ObjectExpression') {
        const s = getStatusFromObjectExpr(arg0)
        if (s !== null) {
          if (s >= 200 && s < 300) tc.hasSuccessStatusAssertion = true
          if (s >= 400 && s < 600) { tc.hasErrorStatusAssertion = true; tc.hasErrorPattern = true }
          tc.asserts.push({ matcher, subjectExpr: 'res.status', line })
        }
      }
    }
  })
}

export function parseVitestApi(
  source: string,
  filePath: string,
  mode: 'api' | 'unit' = 'api'
): { issues: Issue[]; endpoints: EndpointCoverage[]; testCount: number } {
  const ast = parse(source, {
    loc: true,
    range: true,
    jsx: isJsxFile(filePath)
  })

  const bindings = collectHttpBindings(ast)
  const testDataByLine = new Map<number, { endpoints: EndpointCoverage[]; supertestExpects: SupertestExpectInfo[]; body: TSESTree.BlockStatement }>()
  const endpoints: EndpointCoverage[] = []

  // Precompute per-test HTTP endpoints and Supertest .expect() chains
  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type !== 'CallExpression' || !isTestCall(node)) return
      const testName = getTestTitle(node.arguments[0] as TSESTree.Node | undefined)
      const callback = getTestCallback(node)
      if (!testName || !callback) return

      const extracted = extractEndpointsFromTestBody(callback.body, testName, source, filePath, bindings)
      const line = node.loc?.start.line ?? 0
      testDataByLine.set(line, { ...extracted, body: callback.body })
      if (mode === 'api') endpoints.push(...extracted.endpoints)
    }
  })

  const issues: Issue[] = []

  // Per-node rules (excluding Playwright-DOM-specific rules)
  simpleTraverse(ast as TSESTree.Node, {
    enter(node, parent) {
      const noAssertHits = noAssertion(node)
      if (noAssertHits.length > 0) {
        const line = node.loc?.start.line ?? 0
        const hasSupertestExpect = (testDataByLine.get(line)?.supertestExpects.length ?? 0) > 0
        if (!hasSupertestExpect) issues.push(...noAssertHits)
      }
      issues.push(...tautologicalAssertion(node))
      issues.push(...broadStatusAssertion(node))
      issues.push(...swallowedError(node, parent as TSESTree.Node | undefined, source))
    }
  })

  // Source-level rules
  issues.push(...commentedOutAssertion(source))

  // Test-level rules
  const testCases = extractTestCases(ast, source)
  for (const tc of testCases) {
    const testMeta = testDataByLine.get(tc.line)
    if (testMeta) {
      augmentTestCaseForVitest(tc, testMeta.body, testMeta.supertestExpects, source)
    }
    issues.push(...weakAssertionOnly(tc))
    issues.push(...nameBodyMismatch(tc))
    issues.push(...vacuousLoopAssertion(tc))
    if (mode === 'api') {
      issues.push(...statusOnlySuccess(tc, endpoints.some(c => c.scenarioName === tc.name)))
    }
  }

  // File-level rules
  if (mode === 'api' && testCases.length > 0) {
    issues.push(...happyPathOnly(testCases, filePath, endpoints))
  }

  // Count tests (support both standard test/it and .only/.skip/.concurrent modifiers)
  let testCount = 0
  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type !== 'CallExpression' || !isTestCall(node)) return
      const first = node.arguments[0]
      if (!first) return
      const isTitle = (first.type === 'Literal' && typeof first.value === 'string') || first.type === 'TemplateLiteral'
      if (isTitle) testCount++
    }
  })

  return { issues, endpoints, testCount }
}

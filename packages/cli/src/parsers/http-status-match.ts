import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import { normalizeHomogeneousStatusSet } from '../security/classify.js'
import {
  type BoundCallVar,
  type BoundStatusVar,
  type VarScopeTracker,
  buildParentMap,
  containsNode,
  extractMemberPropName,
  getPropertyNode,
  numericArrayLiteral,
  referencesIdentifier,
  sliceRange,
  unwrapTs,
  walkValueIdentifiers,
} from './ts-ast-utils.js'
import { collectPatternIds, createScopeNavigator, isFunctionScopeNode } from './ts-var-scope.js'

export const STATUS_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual'])
export const SET_CONTAIN_MATCHERS = new Set(['toContain', 'toContainEqual'])
export const OBJECT_MATCHERS = new Set(['toMatchObject', 'toEqual', 'toStrictEqual'])

const PAYLOAD_PROP_RE = /^(?:body|data|json|payload)$/i
const STATUS_PROP_RE = /^(?:status|statusCode)$/i
const EXPLICIT_AUTH_HEADER_RE = /\b(?:authorization|cookie|x[-_]?api[-_]?key|x[-_]?auth[-_\w]*|x[-_]?access[-_]?token|x[-_]?session[-_\w]*|bearer)\b/i

/** True when `value` is a valid integer HTTP status code in 100..599. */
export function isValidHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
}

/**
 * True when an AST expression targets a response payload rather than the HTTP response object itself
 * (e.g. `res.body`, `res.data?.user`, `await res.json()`, `res.payload`, or bare `body`/`data`/`payload`).
 */
export function isPayloadSubject(raw: TSESTree.Node | undefined): boolean {
  if (!raw) return false
  let obj: TSESTree.Node = unwrapTs(raw)
  for (let i = 0; i < 15; i++) {
    if (obj.type === 'Identifier') return PAYLOAD_PROP_RE.test(obj.name)
    if (obj.type === 'MemberExpression') {
      const p = extractMemberPropName(obj)
      if (p && PAYLOAD_PROP_RE.test(p)) return true
      obj = unwrapTs(obj.object)
      continue
    }
    if (obj.type === 'CallExpression') {
      obj = unwrapTs(obj.callee)
      continue
    }
    break
  }
  return false
}

/**
 * True when an AST expression accesses a response payload field named `status` / `statusCode`
 * (e.g. `res.body.status`, `res.data?.status`, `res.body['status']`, `(await res.json()).status`, `body.status`),
 * walking only the receiver spine so call arguments like `request.post(url, { data: ... }).status()` are unaffected.
 */
export function isBodyStatusNode(raw: TSESTree.Node | undefined): boolean {
  if (!raw) return false
  let cur = unwrapTs(raw)
  if (cur.type === 'CallExpression' && cur.callee.type === 'MemberExpression') {
    cur = unwrapTs(cur.callee)
  }
  if (cur.type !== 'MemberExpression') return false
  const prop = extractMemberPropName(cur)
  if (!prop || !STATUS_PROP_RE.test(prop)) return false

  return isPayloadSubject(cur.object)
}

export function getStatusFromObjectExpr(obj: TSESTree.ObjectExpression): number | null {
  const direct = getPropertyNode(obj, 'status') ?? getPropertyNode(obj, 'statusCode')
  if (direct) {
    const u = unwrapTs(direct)
    if (u.type === 'Literal' && isValidHttpStatus(u.value)) {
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

/** True when a matcher+arg asserts boolean truthiness (`toBeTruthy()` or `toBe/toEqual/toStrictEqual(true)`). */
export function isOkTrueMatcher(matcher: string, arg0: TSESTree.Node | undefined): boolean {
  return matcher === 'toBeTruthy' || (STATUS_MATCHERS.has(matcher) && arg0?.type === 'Literal' && arg0.value === true)
}

/**
 * True when an assertion checks HTTP `res.ok` / `res.ok()` for truthiness, excluding payload fields
 * such as Axios `expect(res.data.ok).toBe(true)` or `expect(res.body.ok).toBe(true)`.
 */
export function isOkTrueAssertion(
  subject: TSESTree.Node,
  matcher: string,
  arg0: TSESTree.Node | undefined,
  source: string,
  opts?: { requireMethodCall?: boolean }
): boolean {
  if (!isOkTrueMatcher(matcher, arg0)) return false
  if (isPayloadSubject(subject)) return false
  const subjectText = sliceRange(source, subject)
  return opts?.requireMethodCall ? /\.ok\s*\(\s*\)/.test(subjectText) : /\bok\b/.test(subjectText)
}

export interface CollectedAssert {
  node: TSESTree.CallExpression
  subject: TSESTree.Node
  matcher: string
  args: TSESTree.Node[]
  negated: boolean
}

export interface CallForStatusMatch {
  node: TSESTree.CallExpression
  topNode?: TSESTree.CallExpression
  boundVar: BoundCallVar | null
  statusVars: BoundStatusVar[]
  catchScope?: { varName: string; handlerBody: TSESTree.BlockStatement } | null
}

export interface MatchCallStatusOptions {
  allowToBeOK?: boolean
  allowObjectMatchers?: boolean
  requireOkMethodCall?: boolean
}

/**
 * Match an HTTP call against assertions collected in the enclosing test body, handling direct chaining,
 * bound response variables (`res`), destructured/aliased status variables (`{ status: code }`, `const status = res.status()`),
 * homogeneous status sets, object matchers, and `.ok` assertions while guarding payload fields.
 */
export function matchCallStatus(
  call: CallForStatusMatch,
  asserts: readonly CollectedAssert[],
  tracker: VarScopeTracker,
  source: string,
  opts: MatchCallStatusOptions = {}
): number | null {
  let status: number | null = null
  const topNode = call.topNode ?? call.node

  const matchesStatusVar = (expr: TSESTree.Node | undefined, assertNode: TSESTree.CallExpression, kind: 'status' | 'ok'): boolean => {
    if (!expr || call.statusVars.length === 0) return false
    const u = unwrapTs(expr)
    if (u.type !== 'Identifier') return false
    return call.statusVars.some(
      sv => sv.kind === kind && sv.varName === u.name && tracker.isAssertionInWindow(sv, assertNode)
    )
  }

  const isTiedToResponse = (expr: TSESTree.Node | undefined, assertNode: TSESTree.CallExpression): boolean => {
    if (!expr) return false
    if (containsNode(expr, topNode) || containsNode(expr, call.node)) return true
    if (
      call.boundVar !== null &&
      tracker.isAssertionInWindow(call.boundVar, assertNode) &&
      referencesIdentifier(expr, call.boundVar.varName)
    ) {
      return true
    }
    if (
      call.catchScope &&
      containsNode(call.catchScope.handlerBody, expr) &&
      referencesIdentifier(expr, call.catchScope.varName)
    ) {
      return true
    }
    return false
  }

  for (const a of asserts) {
    if (a.negated) continue
    const subjectText = sliceRange(source, a.subject)
    const arg0 = a.args[0] ? unwrapTs(a.args[0]) : undefined

    if (SET_CONTAIN_MATCHERS.has(a.matcher)) {
      const argText = sliceRange(source, arg0)
      const isDirectStatusVar = matchesStatusVar(arg0, a.node, 'status')
      const isResponseStatusExpr =
        !isDirectStatusVar &&
        isTiedToResponse(arg0, a.node) &&
        !isBodyStatusNode(arg0) &&
        /status/i.test(argText)
      if (isDirectStatusVar || isResponseStatusExpr) {
        const nums = numericArrayLiteral(a.subject)
        const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
        if (rep !== null) return rep
      }
    }

    const isStatusVarSubject = matchesStatusVar(a.subject, a.node, 'status')
    const isOkVarSubject = !isStatusVarSubject && matchesStatusVar(a.subject, a.node, 'ok')
    const tiedResponse = !isStatusVarSubject && !isOkVarSubject && isTiedToResponse(a.subject, a.node)

    if (!isStatusVarSubject && !isOkVarSubject && !tiedResponse) continue

    const isStatusSubject =
      isStatusVarSubject || (tiedResponse && !isBodyStatusNode(a.subject) && /status/i.test(subjectText))

    if (
      STATUS_MATCHERS.has(a.matcher) &&
      isStatusSubject &&
      arg0?.type === 'Literal' &&
      isValidHttpStatus(arg0.value)
    ) {
      return arg0.value
    }

    if (a.matcher === 'toBeOneOf' && isStatusSubject) {
      const nums = numericArrayLiteral(arg0)
      const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
      if (rep !== null) return rep
    }

    if (
      opts.allowObjectMatchers &&
      tiedResponse &&
      OBJECT_MATCHERS.has(a.matcher) &&
      !isPayloadSubject(a.subject) &&
      arg0?.type === 'ObjectExpression'
    ) {
      const nestedStatus = getStatusFromObjectExpr(arg0)
      if (nestedStatus !== null) return nestedStatus
    }

    if (opts.allowToBeOK && a.matcher === 'toBeOK' && tiedResponse) {
      status = status ?? 200
    } else if (isOkVarSubject && isOkTrueMatcher(a.matcher, arg0)) {
      status = status ?? 200
    } else if (
      tiedResponse &&
      isOkTrueAssertion(a.subject, a.matcher, arg0, source, { requireMethodCall: opts.requireOkMethodCall })
    ) {
      status = status ?? 200
    }
  }

  return status
}

export interface CallForContext {
  node: TSESTree.CallExpression
  topNode?: TSESTree.CallExpression
  optionsText: string
  boundVar?: BoundCallVar | null
}

function rootMemberIdentifier(node: TSESTree.Node): string | null {
  let cur: TSESTree.Node = unwrapTs(node)
  for (let i = 0; i < 15; i++) {
    if (cur.type === 'Identifier') return cur.name
    if (cur.type === 'MemberExpression') { cur = unwrapTs(cur.object); continue }
    break
  }
  return null
}

function isStepCall(node: TSESTree.Node): node is TSESTree.CallExpression {
  return (
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    node.callee.object.type === 'Identifier' &&
    node.callee.object.name === 'test' &&
    node.callee.property.type === 'Identifier' &&
    node.callee.property.name === 'step'
  )
}

/**
 * Build isolated auth/cross-user classification context for one HTTP call inside a test body.
 * For single-call tests, returns the full test body for backwards compatibility.
 * For multi-call tests, includes only the call's own expression/options, enclosing `test.step` titles,
 * and lexically scoped setup variable initializers & header mutations (`Headers.set`, `headers.Authorization = ...`)
 * referenced by this call, preventing an authenticated setup call's `Authorization` header from leaking
 * into a subsequent unauthenticated call while preserving options objects that contain an inline login call.
 */
export function extractCallContext(
  call: CallForContext,
  testBody: TSESTree.Node,
  source: string,
  allCalls: readonly CallForContext[]
): string {
  if (allCalls.length <= 1) {
    return `${call.optionsText}\n${sliceRange(source, testBody)}`
  }

  const callExpr = call.topNode ?? call.node
  const callStart = callExpr.range?.[0] ?? 0
  const chunks: string[] = []
  if (call.optionsText) chunks.push(call.optionsText)
  const callText = sliceRange(source, callExpr)
  if (callText) chunks.push(callText)
  if (call.boundVar?.varName) chunks.push(call.boundVar.varName)

  const parents = buildParentMap(testBody)
  const { nearestScope, parentScope } = createScopeNavigator(testBody, parents)

  const declsByScope = new Map<TSESTree.Node, Set<string>>()
  const recordPatternDecls = (pattern: TSESTree.Node | null | undefined, scope: TSESTree.Node) => {
    const ids: Array<{ name: string; range: [number, number] }> = []
    collectPatternIds(pattern, ids)
    let set = declsByScope.get(scope)
    if (!set && ids.length > 0) { set = new Set(); declsByScope.set(scope, set) }
    for (const id of ids) set?.add(id.name)
  }

  interface ScopedBinding {
    name: string
    node: TSESTree.Node
    init: TSESTree.Node
    kind: 'decl' | 'assign'
    rawScope: TSESTree.Node
    targetScope: TSESTree.Node
    endPos: number
  }
  interface ScopedMutation {
    node: TSESTree.Node
    exprNode: TSESTree.Node
    rawScope: TSESTree.Node
    targetScope: TSESTree.Node
    endPos: number
  }

  const bindingsByName = new Map<string, ScopedBinding[]>()
  const mutationsByName = new Map<string, ScopedMutation[]>()

  const recordBinding = (
    name: string,
    node: TSESTree.Node,
    init: TSESTree.Node,
    kind: 'decl' | 'assign',
    rawScope: TSESTree.Node
  ) => {
    if (!node.range) return
    let list = bindingsByName.get(name)
    if (!list) { list = []; bindingsByName.set(name, list) }
    list.push({ name, node, init, kind, rawScope, targetScope: rawScope, endPos: node.range[1] })
  }

  const recordMutation = (name: string, node: TSESTree.Node, exprNode: TSESTree.Node, rawScope: TSESTree.Node) => {
    if (!node.range) return
    let list = mutationsByName.get(name)
    if (!list) { list = []; mutationsByName.set(name, list) }
    list.push({ node, exprNode, rawScope, targetScope: testBody, endPos: node.range[1] })
  }

  simpleTraverse(testBody, {
    enter(n) {
      if (isStepCall(n) && containsNode(n, call.node)) {
        const titleNode = n.arguments[0] as TSESTree.Node | undefined
        if (titleNode) chunks.push(sliceRange(source, titleNode))
      }
      if (n.type === 'VariableDeclaration') {
        const scope = nearestScope(n, n.kind === 'var')
        for (const decl of n.declarations) {
          recordPatternDecls(decl.id, scope)
          if (!decl.init) continue
          if (decl.id.type === 'Identifier') {
            recordBinding(decl.id.name, decl, decl.init, 'decl', scope)
          } else if (decl.id.type === 'ObjectPattern') {
            for (const prop of decl.id.properties) {
              if (prop.type === 'Property' && prop.value.type === 'Identifier') {
                recordBinding(prop.value.name, decl, decl.init, 'decl', scope)
              } else if (prop.type === 'Property' && prop.value.type === 'AssignmentPattern' && prop.value.left.type === 'Identifier') {
                recordBinding(prop.value.left.name, decl, decl.init, 'decl', scope)
              }
            }
          }
        }
        return
      }
      if (n.type === 'AssignmentExpression' && n.operator === '=') {
        const rawScope = nearestScope(n, false)
        if (n.left.type === 'Identifier') {
          recordBinding(n.left.name, n, n.right, 'assign', rawScope)
        } else if (n.left.type === 'MemberExpression') {
          const root = rootMemberIdentifier(n.left.object)
          if (root) recordMutation(root, n, n.right, rawScope)
        }
        return
      }
      if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression') {
        const prop = extractMemberPropName(n.callee)
        if (prop === 'set' || prop === 'append') {
          const root = rootMemberIdentifier(n.callee.object)
          if (root) recordMutation(root, n, n, nearestScope(n, false))
        } else if (
          prop === 'assign' &&
          n.callee.object.type === 'Identifier' &&
          n.callee.object.name === 'Object' &&
          n.arguments.length >= 2
        ) {
          const root = rootMemberIdentifier(n.arguments[0] as TSESTree.Node)
          if (root) recordMutation(root, n, n, nearestScope(n, false))
        }
        return
      }
      if (n.type === 'CatchClause' && n.param) {
        recordPatternDecls(n.param, n)
        return
      }
      if (n !== testBody && isFunctionScopeNode(n)) {
        const fn = n as TSESTree.FunctionDeclaration | TSESTree.FunctionExpression | TSESTree.ArrowFunctionExpression
        for (const param of fn.params) {
          recordPatternDecls(param.type === 'TSParameterProperty' ? param.parameter : param, n)
        }
      }
    }
  })

  const resolveDeclScope = (name: string, startScope: TSESTree.Node): TSESTree.Node => {
    let cur: TSESTree.Node | null = startScope
    while (cur) {
      if (declsByScope.get(cur)?.has(name)) return cur
      cur = parentScope(cur)
    }
    return testBody
  }

  for (const [name, list] of bindingsByName) {
    for (const b of list) {
      if (b.kind === 'assign') b.targetScope = resolveDeclScope(name, b.rawScope)
    }
  }
  for (const [name, list] of mutationsByName) {
    for (const m of list) {
      m.targetScope = resolveDeclScope(name, m.rawScope)
    }
  }

  const otherCallNodes = allCalls
    .filter(other => other !== call)
    .map(other => other.topNode ?? other.node)

  const stripOtherCalls = (expr: TSESTree.Node): { text: string; nested: TSESTree.Node[] } => {
    const nested = otherCallNodes.filter(otherNode => containsNode(expr, otherNode))
    if (nested.length === 0 || !expr.range) return { text: sliceRange(source, expr), nested }
    const [baseStart, baseEnd] = expr.range
    const spans = nested
      .map(n => n.range)
      .filter((r): r is [number, number] => Boolean(r))
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const merged: Array<[number, number]> = []
    for (const [s, e] of spans) {
      const prev = merged[merged.length - 1]
      if (prev && s <= prev[1]) prev[1] = Math.max(prev[1], e)
      else merged.push([s, e])
    }
    let out = ''
    let cursor = baseStart
    for (const [s, e] of merged) {
      if (s > cursor) out += source.slice(cursor, s)
      out += ' '
      cursor = Math.max(cursor, e)
    }
    if (cursor < baseEnd) out += source.slice(cursor, baseEnd)
    return { text: out, nested }
  }

  const queue: Array<{ name: string; refSite: TSESTree.Node }> = []
  walkValueIdentifiers(callExpr, id => { queue.push({ name: id.name, refSite: callExpr }) })

  const visited = new Map<string, Set<TSESTree.Node>>()
  let expansions = 0
  while (queue.length > 0 && expansions < 20) {
    const item = queue.shift()
    if (!item) continue
    const { name, refSite } = item
    const refStart = refSite.range?.[0] ?? callStart
    const activeScope = resolveDeclScope(name, nearestScope(refSite, false))

    let seenScopes = visited.get(name)
    if (seenScopes?.has(activeScope)) continue
    if (!seenScopes) { seenScopes = new Set(); visited.set(name, seenScopes) }
    seenScopes.add(activeScope)

    const entries = bindingsByName.get(name)
    let latest: ScopedBinding | null = null
    if (entries) {
      for (const entry of entries) {
        if (entry.targetScope === activeScope && entry.endPos <= refStart && (!latest || entry.endPos > latest.endPos)) {
          latest = entry
        }
      }
    }

    let expandedLatest = false
    if (latest) {
      const { text: strippedInit, nested } = stripOtherCalls(latest.init)
      if (nested.length === 0) {
        expansions++
        expandedLatest = true
        chunks.push(sliceRange(source, latest.node))
        walkValueIdentifiers(latest.init, id => { queue.push({ name: id.name, refSite: latest.init }) })
      } else if (EXPLICIT_AUTH_HEADER_RE.test(strippedInit)) {
        expansions++
        expandedLatest = true
        chunks.push(`${latest.name} = ${strippedInit}`)
        walkValueIdentifiers(latest.init, id => {
          if (!nested.some(n => containsNode(n, id))) {
            queue.push({ name: id.name, refSite: latest.init })
          }
        })
      }
    }

    const muts = mutationsByName.get(name)
    if (muts) {
      const lowerBound = latest ? latest.endPos : 0
      for (const mut of muts) {
        if (mut.targetScope !== activeScope || mut.endPos > refStart || mut.endPos < lowerBound) continue
        const { text: strippedMut, nested } = stripOtherCalls(mut.node)
        if (nested.length === 0) {
          if (!expandedLatest) expansions++
          chunks.push(sliceRange(source, mut.node))
          walkValueIdentifiers(mut.exprNode, id => { queue.push({ name: id.name, refSite: mut.exprNode }) })
        } else if (EXPLICIT_AUTH_HEADER_RE.test(strippedMut)) {
          if (!expandedLatest) expansions++
          chunks.push(strippedMut)
        }
      }
    }
  }

  return chunks.join('\n')
}

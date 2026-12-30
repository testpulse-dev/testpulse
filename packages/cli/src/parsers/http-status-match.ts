import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import { normalizeHomogeneousStatusSet } from '../security/classify.js'
import {
  type BoundCallVar,
  type BoundStatusVar,
  type VarScopeTracker,
  containsNode,
  getPropertyNode,
  numericArrayLiteral,
  referencesIdentifier,
  sliceRange,
  unwrapTs,
} from './ts-ast-utils.js'

export const STATUS_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual'])
export const SET_CONTAIN_MATCHERS = new Set(['toContain', 'toContainEqual'])
export const OBJECT_MATCHERS = new Set(['toMatchObject', 'toEqual', 'toStrictEqual'])

const PAYLOAD_PROP_RE = /^(?:body|data|json|payload)$/i
const STATUS_PROP_RE = /^(?:status|statusCode)$/i

/** True when `value` is a valid integer HTTP status code in 100..599. */
export function isValidHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
}

function memberPropName(node: TSESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value
  }
  return null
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
      const p = memberPropName(obj)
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
  const prop = memberPropName(cur)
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

function collectReferencedIds(root: TSESTree.Node, out: Set<string>): void {
  simpleTraverse(root, {
    enter(n, parent) {
      if (n.type !== 'Identifier') return
      if (parent) {
        if (parent.type === 'MemberExpression' && !parent.computed && parent.property === n) return
        if (parent.type === 'Property' && !parent.computed && !parent.shorthand && parent.key === n) return
        if ((parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && !parent.computed && parent.key === n) return
      }
      out.add(n.name)
    }
  })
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
 * and setup variable initializers referenced by this call (excluding initializers containing other HTTP calls),
 * preventing an authenticated setup call's `Authorization` header from leaking into a subsequent unauthenticated call.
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

  const bindingsByName = new Map<string, Array<{ node: TSESTree.Node; init: TSESTree.Node; endPos: number }>>()
  const recordBinding = (name: string, node: TSESTree.Node, init: TSESTree.Node) => {
    if (!node.range) return
    let list = bindingsByName.get(name)
    if (!list) { list = []; bindingsByName.set(name, list) }
    list.push({ node, init, endPos: node.range[1] })
  }

  simpleTraverse(testBody, {
    enter(n) {
      if (isStepCall(n) && containsNode(n, call.node)) {
        const titleNode = n.arguments[0] as TSESTree.Node | undefined
        if (titleNode) chunks.push(sliceRange(source, titleNode))
      }
      if (n.type === 'VariableDeclarator' && n.init) {
        if (n.id.type === 'Identifier') {
          recordBinding(n.id.name, n, n.init)
        } else if (n.id.type === 'ObjectPattern') {
          for (const prop of n.id.properties) {
            if (prop.type === 'Property' && prop.value.type === 'Identifier') {
              recordBinding(prop.value.name, n, n.init)
            } else if (prop.type === 'Property' && prop.value.type === 'AssignmentPattern' && prop.value.left.type === 'Identifier') {
              recordBinding(prop.value.left.name, n, n.init)
            }
          }
        }
      } else if (n.type === 'AssignmentExpression' && n.operator === '=' && n.left.type === 'Identifier') {
        recordBinding(n.left.name, n, n.right)
      }
    }
  })

  const containsOtherCall = (expr: TSESTree.Node): boolean =>
    allCalls.some(other => {
      if (other === call) return false
      return containsNode(expr, other.node) || (other.topNode !== undefined && containsNode(expr, other.topNode))
    })

  const queue: string[] = []
  const initialRefs = new Set<string>()
  collectReferencedIds(callExpr, initialRefs)
  for (const id of initialRefs) queue.push(id)

  const visited = new Set<string>()
  let expansions = 0
  while (queue.length > 0 && expansions < 20) {
    const name = queue.shift()
    if (!name || visited.has(name)) continue
    visited.add(name)

    const entries = bindingsByName.get(name)
    if (!entries) continue
    let latest: { node: TSESTree.Node; init: TSESTree.Node; endPos: number } | null = null
    for (const entry of entries) {
      if (entry.endPos <= callStart && (!latest || entry.endPos > latest.endPos)) {
        latest = entry
      }
    }
    if (!latest || containsOtherCall(latest.init)) continue

    expansions++
    chunks.push(sliceRange(source, latest.node))
    const nextRefs = new Set<string>()
    collectReferencedIds(latest.init, nextRefs)
    for (const ref of nextRefs) {
      if (!visited.has(ref)) queue.push(ref)
    }
  }

  return chunks.join('\n')
}

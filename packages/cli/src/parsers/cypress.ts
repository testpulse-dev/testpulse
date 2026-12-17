import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { EndpointCoverage, Issue } from '../types.js'
import { classifyOutcome } from '../security/classify.js'
import { noHardWait } from '../rules/no-hard-wait.js'
import { tautologicalAssertion } from '../rules/tautological-assertion.js'
import { swallowedError } from '../rules/swallowed-error.js'
import { commentedOutAssertion } from '../rules/commented-out-assertion.js'
import { vacuousLoopAssertion } from '../rules/vacuous-loop-assertion.js'
import { broadStatusAssertion } from '../rules/broad-status-assertion.js'
import { extractTestCases, getTestCallback } from './playwright-model.js'
import { isJsxFile } from './jsx.js'

const TEST_NAMES = new Set(['it', 'test', 'specify'])
const TEST_MODIFIERS = new Set(['only', 'skip', 'fixme', 'fail', 'slow'])
const HTTP_METHOD_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i
const HEALTH_NAME = /\b(health|ping|liveness|readiness|alive|status page)\b/i
const ACCEPTANCE_NAME = /\b(accepts?|accepted|allows?|allowed|boundary|boundaries|at (min|max)|minimum|maximum)\b/i

const ASSERTING_HELPER = /^(expect|assert|verify|ensure|should)([A-Z_]|$)|^to(Be|Have|Contain|Equal|Match)([A-Z_]|$)|^waitFor(?!Timeout\b)/
const NAMED_ASSERTERS = new Set(['toPass'])
const CYPRESS_BUILTIN_ROOTS = new Set([
  'cy', 'Cypress', 'expect', 'assert', 'it', 'test', 'specify', 'describe', 'context',
  'console', 'Math', 'JSON', 'Date', 'Promise', 'Object', 'Array', 'String', 'Number'
])

/** Detect Cypress test files by naming convention, import, or `cy.*` usage inside Mocha/Cypress tests. */
export function looksLikeCypress(filePath: string, source: string): boolean {
  if (/\.cy\.[cm]?[jt]sx?$/i.test(filePath)) return true
  if (/(?:import\s+(?:[^'"]*\s+from\s+)?|from\s+|require\s*\(\s*)['"]cypress['"]/.test(source)) return true
  return /\b(?:it|test|describe|context|specify)\s*\(/.test(source) && /\bcy\.[a-zA-Z_]/.test(source)
}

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

function rootIdentifier(node: TSESTree.Node): string | null {
  let cur: TSESTree.Node = node
  for (let i = 0; i < 30; i++) {
    if (cur.type === 'CallExpression') cur = cur.callee as TSESTree.Node
    else if (cur.type === 'MemberExpression') cur = cur.object as TSESTree.Node
    else if (cur.type === 'AwaitExpression') cur = cur.argument
    else if (cur.type === 'ChainExpression') cur = cur.expression
    else break
  }
  return cur.type === 'Identifier' ? cur.name : null
}

function calleeLeaf(call: TSESTree.CallExpression): string | null {
  const c = call.callee
  if (c.type === 'Identifier') return c.name
  if (c.type === 'MemberExpression' && c.property.type === 'Identifier') return c.property.name
  return null
}

function isCypressTestCall(node: TSESTree.CallExpression): boolean {
  const c = node.callee
  if (c.type === 'Identifier') return TEST_NAMES.has(c.name)
  if (
    c.type === 'MemberExpression' &&
    c.object.type === 'Identifier' &&
    TEST_NAMES.has(c.object.name) &&
    c.property.type === 'Identifier' &&
    TEST_MODIFIERS.has(c.property.name)
  ) {
    return true
  }
  return false
}

function getTestTitle(arg: TSESTree.Node | undefined): string | null {
  if (!arg) return null
  if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value
  if (arg.type === 'TemplateLiteral' && arg.expressions.length === 0) {
    return arg.quasis.map(q => q.value.cooked ?? '').join('')
  }
  return null
}

function urlFromArg(arg: TSESTree.Node | undefined): string | null {
  if (!arg) return null
  const u = unwrapTs(arg)
  if (u.type === 'Literal' && typeof u.value === 'string') return u.value
  if (u.type === 'TemplateLiteral') {
    const leadingBase =
      u.expressions.length > 0 &&
      (u.quasis[0].value.cooked ?? '') === '' &&
      (u.quasis[1]?.value.cooked ?? '').startsWith('/')
    let out = ''
    u.quasis.forEach((q, i) => {
      out += q.value.cooked ?? ''
      if (i < u.expressions.length && !(leadingBase && i === 0)) out += ':id'
    })
    return out
  }
  if (u.type === 'BinaryExpression' && u.operator === '+') {
    const left = urlFromArg(u.left as TSESTree.Node)
    if (left === null) {
      const leftRef = unwrapTs(u.left as TSESTree.Node)
      const leftIsRef = leftRef.type === 'Identifier' || leftRef.type === 'MemberExpression'
      const right = unwrapTs(u.right as TSESTree.Node)
      if (leftIsRef && right.type === 'Literal' && typeof right.value === 'string' && right.value.startsWith('/')) {
        return right.value
      }
      return null
    }
    const right = unwrapTs(u.right as TSESTree.Node)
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
  const v = getPropertyNode(obj, keyName)
  if (!v) return null
  const u = unwrapTs(v)
  return u.type === 'Literal' && typeof u.value === 'string' ? u.value : null
}

function getBooleanProp(obj: TSESTree.ObjectExpression, keyName: string): boolean | null {
  const v = getPropertyNode(obj, keyName)
  if (!v) return null
  const u = unwrapTs(v)
  return u.type === 'Literal' && typeof u.value === 'boolean' ? u.value : null
}

function isCyCall(call: TSESTree.CallExpression, methodName: string): boolean {
  return (
    call.callee.type === 'MemberExpression' &&
    call.callee.object.type === 'Identifier' &&
    call.callee.object.name === 'cy' &&
    call.callee.property.type === 'Identifier' &&
    call.callee.property.name === methodName
  )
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

function sliceRange(source: string, node: TSESTree.Node | undefined): string {
  return node?.range ? source.slice(node.range[0], node.range[1]) : ''
}

interface CyRequestCall {
  node: TSESTree.CallExpression
  verb: string
  url: string
  optionsText: string
  failOnStatusCodeFalse: boolean
  line: number
  chainCalls: Array<{ method: string; call: TSESTree.CallExpression }>
}

function parseCyRequestCall(
  call: TSESTree.CallExpression,
  parents: WeakMap<TSESTree.Node, TSESTree.Node>,
  source: string
): CyRequestCall | null {
  const args = call.arguments as TSESTree.Node[]
  if (args.length === 0) return null

  let verb = 'GET'
  let url: string | null = null
  let optionsText = ''
  let failOnStatusCodeFalse = false

  const arg0 = unwrapTs(args[0])
  if (arg0.type === 'ObjectExpression') {
    const m = getStringProp(arg0, 'method')
    if (m) verb = m.toUpperCase()
    url = urlFromArg(getPropertyNode(arg0, 'url') ?? undefined)
    failOnStatusCodeFalse = getBooleanProp(arg0, 'failOnStatusCode') === false
    optionsText = sliceRange(source, arg0)
  } else if (
    args.length >= 2 &&
    arg0.type === 'Literal' &&
    typeof arg0.value === 'string' &&
    HTTP_METHOD_RE.test(arg0.value.trim())
  ) {
    verb = arg0.value.trim().toUpperCase()
    url = urlFromArg(args[1])
    optionsText = args.slice(2).map(a => sliceRange(source, a)).join('\n')
  } else {
    url = urlFromArg(args[0])
    optionsText = args.slice(1).map(a => sliceRange(source, a)).join('\n')
  }

  if (url === null) return null

  const chainCalls: Array<{ method: string; call: TSESTree.CallExpression }> = []
  let cur: TSESTree.CallExpression = call
  for (;;) {
    const p = parents.get(cur)
    if (!p || p.type !== 'MemberExpression' || p.object !== cur) break
    const gp = parents.get(p)
    if (!gp || gp.type !== 'CallExpression' || gp.callee !== p) break
    cur = gp
    if (p.property.type === 'Identifier') {
      chainCalls.push({ method: p.property.name, call: cur })
    }
  }

  return {
    node: call,
    verb,
    url,
    optionsText,
    failOnStatusCodeFalse,
    line: call.loc?.start.line ?? 0,
    chainCalls
  }
}

function extractStatusFromExpectBlock(body: TSESTree.Node, source: string): {
  status: number | null
  assertsStatus: boolean
  assertsBodyOrOther: boolean
  hasSuccessStatus: boolean
  hasErrorStatus: boolean
} {
  let status: number | null = null
  let assertsStatus = false
  let assertsBodyOrOther = false
  let hasSuccessStatus = false
  let hasErrorStatus = false

  simpleTraverse(body, {
    enter(inner) {
      if (inner.type !== 'CallExpression') return
      const callee = inner.callee

      // Chai/Jest: expect(subject)...matcher(arg)
      if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
        const matcher = callee.property.name
        let obj: TSESTree.Node = callee.object as TSESTree.Node
        let negated = false
        while (obj.type === 'MemberExpression') {
          if (obj.property.type === 'Identifier' && obj.property.name === 'not') negated = !negated
          obj = obj.object as TSESTree.Node
        }
        if (obj.type === 'CallExpression' && obj.callee.type === 'Identifier' && obj.callee.name === 'expect' && obj.arguments[0]) {
          const subjectText = sliceRange(source, obj.arguments[0] as TSESTree.Node)
          if (/\b(status|statusCode)\b/i.test(subjectText)) {
            assertsStatus = true
            if (!negated) {
              const arg0 = inner.arguments[0] ? unwrapTs(inner.arguments[0] as TSESTree.Node) : undefined
              if (
                ['eq', 'equal', 'eql', 'toBe', 'toEqual', 'toStrictEqual'].includes(matcher) &&
                arg0?.type === 'Literal' &&
                typeof arg0.value === 'number'
              ) {
                status = status ?? arg0.value
                if (arg0.value >= 200 && arg0.value < 300) hasSuccessStatus = true
                if (arg0.value >= 400 && arg0.value < 600) hasErrorStatus = true
              } else if (matcher === 'oneOf' && arg0?.type === 'ArrayExpression') {
                const nums = arg0.elements
                  .filter((e): e is TSESTree.Literal => e !== null && e.type === 'Literal' && typeof e.value === 'number')
                  .map(e => e.value as number)
                if (nums.length > 0) {
                  const all2xx = nums.every(n => n >= 200 && n < 300)
                  const allErr = nums.every(n => n >= 400 && n < 600)
                  if (all2xx) { status = status ?? nums[0]; hasSuccessStatus = true }
                  else if (allErr) { status = status ?? nums[0]; hasErrorStatus = true }
                }
              }
            }
          } else {
            assertsBodyOrOther = true
          }
          return
        }
      }

      // Chai TDD: assert.equal(res.status, 200) / assert.strictEqual(res.status, 401)
      if (
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        callee.object.name === 'assert' &&
        callee.property.type === 'Identifier'
      ) {
        const fnName = callee.property.name
        const a0 = inner.arguments[0] as TSESTree.Node | undefined
        const a1 = inner.arguments[1] ? unwrapTs(inner.arguments[1] as TSESTree.Node) : undefined
        const s0 = sliceRange(source, a0)
        if (/\b(status|statusCode)\b/i.test(s0)) {
          assertsStatus = true
          if (['equal', 'strictEqual', 'deepEqual'].includes(fnName) && a1?.type === 'Literal' && typeof a1.value === 'number') {
            status = status ?? a1.value
            if (a1.value >= 200 && a1.value < 300) hasSuccessStatus = true
            if (a1.value >= 400 && a1.value < 600) hasErrorStatus = true
          }
        } else {
          assertsBodyOrOther = true
        }
      }
    }
  })

  return { status, assertsStatus, assertsBodyOrOther, hasSuccessStatus, hasErrorStatus }
}

function analyzeCyRequestChain(req: CyRequestCall, source: string): {
  status: number | null
  hasExplicitAssertion: boolean
  assertsStatusOnly: boolean
  hasBodyAssertion: boolean
  hasErrorStatus: boolean
  hasSuccessStatus: boolean
} {
  let status: number | null = null
  let hasExplicitAssertion = false
  let hasBodyAssertion = false
  let hasErrorStatus = false
  let hasSuccessStatus = false
  let currentItsProp: string | null = null

  for (const step of req.chainCalls) {
    if (step.method === 'its') {
      const a0 = step.call.arguments[0] as TSESTree.Node | undefined
      currentItsProp = a0?.type === 'Literal' && typeof a0.value === 'string' ? a0.value : null
      if (currentItsProp && !/^(status|statusCode)$/i.test(currentItsProp)) {
        hasBodyAssertion = true
      }
    } else if (step.method === 'should' || step.method === 'and') {
      hasExplicitAssertion = true
      const a0 = step.call.arguments[0] as TSESTree.Node | undefined
      const a1 = step.call.arguments[1] ? unwrapTs(step.call.arguments[1] as TSESTree.Node) : undefined
      if (a0 && (a0.type === 'ArrowFunctionExpression' || a0.type === 'FunctionExpression')) {
        const res = extractStatusFromExpectBlock(a0.body as TSESTree.Node, source)
        if (res.status !== null && status === null) status = res.status
        if (res.assertsBodyOrOther) hasBodyAssertion = true
        if (res.hasErrorStatus) hasErrorStatus = true
        if (res.hasSuccessStatus) hasSuccessStatus = true
      } else if (a0?.type === 'Literal' && typeof a0.value === 'string') {
        const chainer = a0.value
        const isNegated = chainer.startsWith('not.')
        if (currentItsProp && /^(status|statusCode)$/i.test(currentItsProp)) {
          if (!isNegated && ['eq', 'equal', 'eql'].includes(chainer) && a1?.type === 'Literal' && typeof a1.value === 'number') {
            if (status === null) status = a1.value
            if (a1.value >= 200 && a1.value < 300) hasSuccessStatus = true
            if (a1.value >= 400 && a1.value < 600) hasErrorStatus = true
          } else if (!isNegated && chainer === 'be.oneOf' && a1?.type === 'ArrayExpression') {
            const nums = a1.elements
              .filter((e): e is TSESTree.Literal => e !== null && e.type === 'Literal' && typeof e.value === 'number')
              .map(e => e.value as number)
            if (nums.length > 0) {
              if (nums.every(n => n >= 200 && n < 300)) {
                if (status === null) status = nums[0]
                hasSuccessStatus = true
              } else if (nums.every(n => n >= 400 && n < 600)) {
                if (status === null) status = nums[0]
                hasErrorStatus = true
              }
            }
          }
        } else {
          hasBodyAssertion = true
        }
      }
    } else if (step.method === 'then') {
      const a0 = step.call.arguments[0] as TSESTree.Node | undefined
      if (a0 && (a0.type === 'ArrowFunctionExpression' || a0.type === 'FunctionExpression')) {
        const res = extractStatusFromExpectBlock(a0.body as TSESTree.Node, source)
        if (res.assertsStatus || res.assertsBodyOrOther) hasExplicitAssertion = true
        if (res.status !== null && status === null) status = res.status
        if (res.assertsBodyOrOther) hasBodyAssertion = true
        if (res.hasErrorStatus) hasErrorStatus = true
        if (res.hasSuccessStatus) hasSuccessStatus = true
      }
    }
  }

  const assertsStatusOnly = !hasBodyAssertion && !hasErrorStatus && (hasSuccessStatus || !req.failOnStatusCodeFalse)
  return { status, hasExplicitAssertion, assertsStatusOnly, hasBodyAssertion, hasErrorStatus, hasSuccessStatus }
}

/** Extract `cy.request(...)` calls and expected status outcomes for security-coverage. */
export function extractCypressEndpoints(source: string, filePath: string, preParsedAst?: TSESTree.Program): EndpointCoverage[] {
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

  const out: EndpointCoverage[] = []

  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type !== 'CallExpression' || !isCypressTestCall(node)) return
      const testName = getTestTitle(node.arguments[0] as TSESTree.Node | undefined)
      const callback = getTestCallback(node)
      if (!testName || !callback) return

      const parents = buildParentMap(callback.body as TSESTree.Node)
      const testSource = sliceRange(source, callback.body)

      simpleTraverse(callback.body as TSESTree.Node, {
        enter(inner) {
          if (inner.type !== 'CallExpression' || !isCyCall(inner, 'request')) return
          const req = parseCyRequestCall(inner, parents, source)
          if (!req) return

          const analyzed = analyzeCyRequestChain(req, source)
          const kinds = classifyOutcome({
            status: analyzed.status,
            scenarioName: testName,
            contextText: `${req.optionsText}\n${testSource}`
          })

          out.push({
            verb: req.verb,
            path: req.url,
            file: filePath,
            line: req.line,
            scenarioName: testName,
            via: 'direct',
            kinds,
            status: analyzed.status
          })
        }
      })
    }
  })

  return out
}

export function countCypressTests(ast: TSESTree.Program): number {
  let count = 0
  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type !== 'CallExpression' || !isCypressTestCall(node)) return
      const first = node.arguments[0]
      if (!first) return
      const isTitle = (first.type === 'Literal' && typeof first.value === 'string') || first.type === 'TemplateLiteral'
      if (isTitle) count++
    }
  })
  return count
}

function isOnCyRequestChain(node: TSESTree.CallExpression): boolean {
  let cur: TSESTree.Node = node
  for (let i = 0; i < 30; i++) {
    if (cur.type === 'CallExpression') {
      if (isCyCall(cur, 'request')) return true
      cur = cur.callee as TSESTree.Node
    } else if (cur.type === 'MemberExpression') {
      cur = cur.object as TSESTree.Node
    } else if (cur.type === 'ChainExpression') {
      cur = cur.expression
    } else {
      break
    }
  }
  return false
}

function inspectCypressTest(
  testNode: TSESTree.CallExpression,
  testName: string,
  callbackBody: TSESTree.BlockStatement,
  source: string
): { noAssertionIssue: Issue | null; statusOnlyIssue: Issue | null } {
  const parents = buildParentMap(callbackBody as TSESTree.Node)
  const testLine = testNode.loc?.start.line ?? 0

  let hasAssertion = false
  let callsProjectCode = false
  let hasHelperAssertion = false
  let firstVisitPos: number | null = null
  const nonRequestShouldPositions: number[] = []
  let hasNonStatusExpect = false
  let hasErrorStatusExpect = false
  const cyRequests: CyRequestCall[] = []

  simpleTraverse(callbackBody as TSESTree.Node, {
    enter(inner) {
      if (inner.type !== 'CallExpression') return
      const callee = inner.callee
      const pos = inner.range?.[0] ?? 0

      if (isCyCall(inner, 'visit')) {
        if (firstVisitPos === null || pos < firstVisitPos) firstVisitPos = pos
      }

      if (isCyCall(inner, 'request')) {
        const req = parseCyRequestCall(inner, parents, source)
        if (req) {
          cyRequests.push(req)
          if (!req.failOnStatusCodeFalse) hasAssertion = true
        }
      }

      // .should(...) or .and(...)
      if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
        const prop = callee.property.name
        if (prop === 'should' || prop === 'and') {
          hasAssertion = true
          if (!isOnCyRequestChain(inner)) {
            nonRequestShouldPositions.push(pos)
          }
        }
      }

      // expect(...) or assert(...) / assert.<method>(...)
      const root = rootIdentifier(inner)
      if (root === 'expect' || root === 'assert') {
        hasAssertion = true
      }

      // Asserting helpers / Page Objects (exclude Cypress built-in `cy` chains like `.should()`)
      const leaf = calleeLeaf(inner)
      if (leaf && (ASSERTING_HELPER.test(leaf) || NAMED_ASSERTERS.has(leaf)) && !CYPRESS_BUILTIN_ROOTS.has(root ?? '')) {
        hasAssertion = true
        hasHelperAssertion = true
      }

      if (root && !CYPRESS_BUILTIN_ROOTS.has(root)) {
        callsProjectCode = true
      }
    }
  })

  // Evaluate UI assertion after traversal so chained `cy.visit(...).contains(...).should(...)`
  // (where outer `.should()` starts at the exact same `range[0]` as `cy.visit()`) is detected reliably.
  const visitPos = firstVisitPos
  const hasUiAssertionAfterVisit =
    visitPos !== null && nonRequestShouldPositions.some(pos => pos >= visitPos)

  // Also check standalone expect/assert calls inside the test (e.g. inside .then()) for body vs status
  const blockStats = extractStatusFromExpectBlock(callbackBody as TSESTree.Node, source)
  if (blockStats.assertsBodyOrOther) hasNonStatusExpect = true
  if (blockStats.hasErrorStatus) hasErrorStatusExpect = true

  let noAssertionIssue: Issue | null = null
  if (!hasAssertion) {
    noAssertionIssue = {
      rule: 'no-assertion',
      severity: callsProjectCode ? 'warning' : 'critical',
      message: callsProjectCode
        ? `Test "${testName}" has no visible assertion — it only calls helpers/page objects; verify they assert, or add a .should() / expect()`
        : `Test "${testName}" has no assertions — it will always pass`,
      line: testLine,
      category: 'ai-slop',
      suggestion: 'Add at least one .should() or expect() assertion that verifies the behaviour described in the test name'
    }
  }

  // status-only-success: only for API-focused cy.request tests
  let statusOnlyIssue: Issue | null = null
  if (
    cyRequests.length > 0 &&
    hasAssertion &&
    !HEALTH_NAME.test(testName) &&
    !ACCEPTANCE_NAME.test(testName) &&
    !hasHelperAssertion &&
    !hasErrorStatusExpect &&
    !(firstVisitPos !== null && hasUiAssertionAfterVisit)
  ) {
    const analyzed = cyRequests.map(r => analyzeCyRequestChain(r, source))
    const anyBody = hasNonStatusExpect || analyzed.some(a => a.hasBodyAssertion)
    const anyErr = analyzed.some(a => a.hasErrorStatus)
    const anyStatusOnly = analyzed.some(a => a.assertsStatusOnly)

    if (!anyBody && !anyErr && anyStatusOnly) {
      statusOnlyIssue = {
        rule: 'status-only-success',
        severity: 'warning',
        message: `Test "${testName}" asserts only a 2xx status on cy.request() — the returned/changed data is never verified`,
        line: testLine,
        category: 'ai-slop',
        suggestion: 'Also assert the response body (e.g. .its("body") or expect(res.body)...) so a wrong payload or no-op would fail'
      }
    }
  }

  return { noAssertionIssue, statusOnlyIssue }
}

/** Parse a Cypress test file for quality issues and `cy.request()` security-coverage endpoints. */
export function parseCypressDetailed(
  source: string,
  filePath: string
): { issues: Issue[]; endpoints: EndpointCoverage[]; testCount: number } {
  const ast = parse(source, {
    loc: true,
    range: true,
    jsx: isJsxFile(filePath)
  })

  const issues: Issue[] = []

  // Per-node rules: cy.wait(number), helper sleeps, tautological assertions, swallowed errors
  simpleTraverse(ast as TSESTree.Node, {
    enter(node, parent) {
      // cy.wait(numberLiteral) -> no-hard-wait (excludes cy.wait('@alias'), cy.wait(['@a']), variables)
      if (
        node.type === 'CallExpression' &&
        node.callee.type === 'MemberExpression' &&
        node.callee.property.type === 'Identifier' &&
        node.callee.property.name === 'wait' &&
        rootIdentifier(node) === 'cy'
      ) {
        const arg0 = node.arguments[0] as TSESTree.Node | undefined
        if (arg0?.type === 'Literal' && typeof arg0.value === 'number') {
          issues.push({
            rule: 'no-hard-wait',
            severity: 'warning',
            message: `Avoid cy.wait(${arg0.value}) — wait on an aliased cy.intercept() request or use retryable .should() assertions instead`,
            line: node.loc?.start.line ?? 0,
            category: 'ai-slop',
            suggestion: 'Use cy.intercept(...).as("alias") + cy.wait("@alias") instead of a fixed millisecond wait'
          })
        }
      }

      // Helper sleeps (`helpers.sleep(...)`)
      issues.push(...noHardWait(node))

      // Shared AST rules
      issues.push(...tautologicalAssertion(node))
      issues.push(...broadStatusAssertion(node))
      issues.push(...swallowedError(node, parent as TSESTree.Node | undefined, source))

      // Per-test Cypress no-assertion and status-only-success
      if (node.type === 'CallExpression' && isCypressTestCall(node)) {
        const testName = getTestTitle(node.arguments[0] as TSESTree.Node | undefined)
        const callback = getTestCallback(node)
        if (testName !== null && callback) {
          const { noAssertionIssue, statusOnlyIssue } = inspectCypressTest(node, testName, callback.body, source)
          if (noAssertionIssue) issues.push(noAssertionIssue)
          if (statusOnlyIssue) issues.push(statusOnlyIssue)
        }
      }
    }
  })

  // Source-level rules
  issues.push(...commentedOutAssertion(source))

  // Test-level shared rules (`vacuous-loop-assertion`)
  // Extract test cases (playwright-model handles `it`/`test`; also cover `specify` vacuous loops cleanly)
  const testCases = extractTestCases(ast, source)
  for (const tc of testCases) {
    issues.push(...vacuousLoopAssertion(tc))
  }

  // Handle `specify(...)` vacuous loops if any
  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'specify') return
      const nameArg = node.arguments[0]
      const callback = getTestCallback(node)
      if (!nameArg || nameArg.type !== 'Literal' || typeof nameArg.value !== 'string' || !callback) return
      const testName = nameArg.value
      const whole = callback.range ? source.slice(callback.range[0], callback.range[1]) : ''
      simpleTraverse(callback.body as TSESTree.Node, {
        enter(inner) {
          if (inner.type !== 'ForOfStatement' || !inner.right.range || !inner.body.range) return
          const listText = source.slice(inner.right.range[0], inner.right.range[1]).trim()
          const bodyText = source.slice(inner.body.range[0], inner.body.range[1])
          if (!/\b(?:expect|should|assert)\b/.test(bodyText)) return
          const esc = listText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const checked = new RegExp(`${esc}\\s*\\)?\\.length|expect\\(\\s*${esc}\\s*\\)\\.(?:toHaveLength|not\\.toEqual|not\\.toHaveLength|toBeGreaterThan|to\\.have\\.length)`).test(whole)
          const literalList = new RegExp(`(const|let|var)\\s+${esc}\\s*(:[^=]+)?=\\s*\\[`).test(whole) || /^\[/.test(listText)
          if (!checked && !literalList) {
            issues.push({
              rule: 'vacuous-loop-assertion',
              severity: 'warning',
              message: `Assertions inside a loop in "${testName}" never run if the list is empty — the test can pass on no data`,
              line: inner.loc?.start.line ?? 0,
              category: 'ai-slop',
              suggestion: 'Assert the list is non-empty before looping, or use a length assertion'
            })
          }
        }
      })
    }
  })

  const endpoints = extractCypressEndpoints(source, filePath, ast)
  const testCount = countCypressTests(ast)

  return { issues, endpoints, testCount }
}

import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { EndpointCoverage, Issue } from '../types.js'
import { classifyOutcome, normalizeHomogeneousStatusSet } from '../security/classify.js'
import { noHardWait } from '../rules/no-hard-wait.js'
import { tautologicalAssertion } from '../rules/tautological-assertion.js'
import { swallowedError } from '../rules/swallowed-error.js'
import { commentedOutAssertion } from '../rules/commented-out-assertion.js'
import { vacuousLoopAssertion } from '../rules/vacuous-loop-assertion.js'
import { broadStatusAssertion } from '../rules/broad-status-assertion.js'
import { extractReceiverTypes, extractTestCases, getTestCallback } from './playwright-model.js'
import { extractCallContext, isBodyStatusNode, isPayloadSubject, isValidHttpStatus } from './http-status-match.js'
import { isJsxFile } from './jsx.js'
import type { TsProjectIndex } from './ts-project.js'
import {
  buildParentMap,
  countTestsInAst,
  extractMemberPropName,
  getBooleanProp,
  getPropertyNode,
  getStringProp,
  getTestTitle,
  isExpectAssertionCall,
  numericArrayLiteral,
  rootIdentifierName,
  sliceRange,
  traverseActiveAst,
  unwrapExpectChain,
  unwrapExpectPropertyAssertion,
  unwrapTs,
  urlFromArg,
  walkActiveTests,
} from './ts-ast-utils.js'

const HTTP_METHOD_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i
const HEALTH_NAME = /\b(health|ping|liveness|readiness|alive|status page)\b/i
const ACCEPTANCE_NAME = /\b(accepts?|accepted|allows?|allowed|boundary|boundaries|at (min|max)|minimum|maximum)\b/i
const CYPRESS_SUITE_OR_TEST_RE = /\b(?:it|test|describe|context|specify|xdescribe|xcontext|xit|xtest)(?:\.[a-zA-Z_]\w*){0,3}[ \t]*\(/
const CY_EQ_CHAINER_RE = /^(?:(?:to\.)?(?:be\.)?)?(?:eq|equal|eql|deep\.equal)$/
const CY_ONE_OF_CHAINER_RE = /^(?:(?:to\.)?be\.)?oneOf$/
const CY_FIND_BY_RE = /^find(?:All)?By[A-Z]/

const ASSERTING_HELPER = /^(expect|assert|verify|ensure|should)([A-Z_]|$)|^to(Be|Have|Contain|Equal|Match)([A-Z_]|$)|^waitFor(?!Timeout\b)/
const NAMED_ASSERTERS = new Set(['toPass'])
const CYPRESS_BUILTIN_ROOTS = new Set([
  'cy', 'Cypress', 'expect', 'assert', 'it', 'test', 'specify', 'describe', 'context',
  'console', 'Math', 'JSON', 'Date', 'Promise', 'Object', 'Array', 'String', 'Number'
])
const CYPRESS_NON_ASSERTING_COMMANDS = new Set([
  'visit', 'get', 'getAllLocalStorage', 'getAllSessionStorage', 'getAllCookies',
  'click', 'dblclick', 'rightclick', 'type', 'clear', 'submit',
  'wait', 'intercept', 'request', 'fixture', 'viewport', 'reload', 'go',
  'log', 'task', 'exec', 'readFile', 'writeFile', 'screenshot',
  'scrollTo', 'scrollIntoView', 'focus', 'blur', 'focused',
  'check', 'uncheck', 'select', 'selectFile', 'trigger', 'hover',
  'invoke', 'its', 'then', 'within', 'wrap', 'as', 'alias', 'spread', 'each', 'end',
  'pause', 'debug', 'clock', 'tick', 'spy', 'stub',
  'setCookie', 'getCookie', 'getCookies', 'clearCookie', 'clearCookies',
  'clearLocalStorage', 'clearAllLocalStorage', 'clearAllSessionStorage', 'clearAllCookies',
  'session', 'origin', 'url', 'title', 'location', 'hash', 'window', 'document', 'root', 'shadow',
  'eq', 'first', 'last', 'find', 'filter', 'not', 'children', 'parent', 'parents', 'parentsUntil',
  'siblings', 'next', 'nextAll', 'nextUntil', 'prev', 'prevAll', 'prevUntil', 'closest',
  'press'
])

const CYPRESS_ACTION_COMMANDS = new Set([
  'click', 'type', 'clear', 'check', 'uncheck', 'select', 'trigger',
  'focus', 'blur', 'dblclick', 'rightclick', 'submit', 'selectFile'
])

const CYPRESS_CHAIN_PASSTHROUGH_COMMANDS = new Set([
  'first', 'last', 'eq', 'parent', 'parents', 'parentsUntil', 'closest',
  'find', 'filter', 'scrollIntoView', 'children', 'siblings',
  'next', 'nextAll', 'nextUntil', 'prev', 'prevAll', 'prevUntil',
  'not', 'its', 'invoke', 'as', 'contains'
])

function cyRequestFailOnStatusCodeFalse(call: TSESTree.CallExpression): boolean {
  const arg0 = call.arguments[0] ? unwrapTs(call.arguments[0] as TSESTree.Node) : undefined
  return arg0?.type === 'ObjectExpression' && getBooleanProp(arg0, 'failOnStatusCode') === false
}

function isChainedIntoActionCommand(
  call: TSESTree.CallExpression,
  parents: WeakMap<TSESTree.Node, TSESTree.Node>
): boolean {
  let cur: TSESTree.Node = call
  for (let steps = 0; steps < 20; steps++) {
    let p = parents.get(cur)
    while (p && (p.type === 'ChainExpression' || p.type === 'TSNonNullExpression')) {
      cur = p
      p = parents.get(cur)
    }
    if (p?.type !== 'MemberExpression' || p.object !== cur) return false
    const nextProp = extractMemberPropName(p)
    if (!nextProp) return false
    if (CYPRESS_ACTION_COMMANDS.has(nextProp)) return true
    if (!CYPRESS_CHAIN_PASSTHROUGH_COMMANDS.has(nextProp)) return false
    const nextCall = parents.get(p)
    if (nextCall?.type !== 'CallExpression' || nextCall.callee !== p) return false
    cur = nextCall
  }
  return false
}

/** Detect Cypress test files by naming convention, import, or `cy.*` usage inside Mocha/Cypress tests. */
export function looksLikeCypress(filePath: string, source: string): boolean {
  if (/\.cy\.[cm]?[jt]sx?$/i.test(filePath)) return true
  if (/(?:import\s+|from\s+|require\s*\(\s*)['"]cypress['"]/.test(source)) return true
  return CYPRESS_SUITE_OR_TEST_RE.test(source) && /\bcy\.[a-zA-Z_]/.test(source)
}

function calleeLeaf(call: TSESTree.CallExpression): string | null {
  const c = call.callee
  if (c.type === 'Identifier') return c.name
  if (c.type === 'MemberExpression' && c.property.type === 'Identifier') return c.property.name
  return null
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
    if (p?.type !== 'MemberExpression' || p.object !== cur) break
    const gp = parents.get(p)
    if (gp?.type !== 'CallExpression' || gp.callee !== p) break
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
      if (inner.type === 'MemberExpression') {
        const propAssert = unwrapExpectPropertyAssertion(inner)
        if (propAssert) {
          const subjectText = sliceRange(source, propAssert.subject)
          if (!isBodyStatusNode(propAssert.subject) && /\b(status|statusCode)\b/i.test(subjectText)) assertsStatus = true
          else assertsBodyOrOther = true
        }
        return
      }
      if (inner.type !== 'CallExpression') return
      const callee = inner.callee

      // Chai/Jest: expect(subject)...matcher(arg)
      if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
        const matcher = callee.property.name
        const chain = unwrapExpectChain(callee.object as TSESTree.Node)
        if (chain) {
          const { subject, negated } = chain
          const subjectText = sliceRange(source, subject)
          const arg0 = inner.arguments[0] ? unwrapTs(inner.arguments[0] as TSESTree.Node) : undefined
          const arg1 = inner.arguments[1] ? unwrapTs(inner.arguments[1] as TSESTree.Node) : undefined

          // expect(res).to.have.property('status', 401)
          if (
            matcher === 'property' &&
            !isPayloadSubject(subject) &&
            arg0?.type === 'Literal' &&
            typeof arg0.value === 'string' &&
            /^(status|statusCode)$/i.test(arg0.value)
          ) {
            assertsStatus = true
            if (!negated && arg1?.type === 'Literal' && isValidHttpStatus(arg1.value)) {
              status = status ?? arg1.value
              if (arg1.value >= 200 && arg1.value < 300) hasSuccessStatus = true
              if (arg1.value >= 400 && arg1.value < 600) hasErrorStatus = true
            }
            return
          }

          if (['include', 'includes', 'contain', 'contains'].includes(matcher)) {
            const argText = sliceRange(source, arg0)
            if (arg0 && !isBodyStatusNode(arg0) && /\b(status|statusCode)\b/i.test(argText)) {
              assertsStatus = true
              if (!negated) {
                const nums = numericArrayLiteral(subject)
                const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
                if (rep !== null) {
                  status = status ?? rep
                  if (rep >= 200 && rep < 300) hasSuccessStatus = true
                  if (rep >= 400 && rep < 600) hasErrorStatus = true
                }
              }
              return
            }
          }

          if (!isBodyStatusNode(subject) && /\b(status|statusCode)\b/i.test(subjectText)) {
            assertsStatus = true
            if (!negated) {
              if (
                ['eq', 'equal', 'eql', 'toBe', 'toEqual', 'toStrictEqual'].includes(matcher) &&
                arg0?.type === 'Literal' &&
                isValidHttpStatus(arg0.value)
              ) {
                status = status ?? arg0.value
                if (arg0.value >= 200 && arg0.value < 300) hasSuccessStatus = true
                if (arg0.value >= 400 && arg0.value < 600) hasErrorStatus = true
              } else if (matcher === 'oneOf') {
                const nums = numericArrayLiteral(arg0)
                const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
                if (rep !== null) {
                  status = status ?? rep
                  if (rep >= 200 && rep < 300) hasSuccessStatus = true
                  if (rep >= 400 && rep < 600) hasErrorStatus = true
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
        if (!isBodyStatusNode(a0) && /\b(status|statusCode)\b/i.test(s0)) {
          assertsStatus = true
          if (['equal', 'strictEqual', 'deepEqual'].includes(fnName) && a1?.type === 'Literal' && isValidHttpStatus(a1.value)) {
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
  const itsPath: Array<string | null> = []

  for (const step of req.chainCalls) {
    if (step.method === 'its') {
      const a0 = step.call.arguments[0] ? unwrapTs(step.call.arguments[0] as TSESTree.Node) : undefined
      itsPath.push(a0?.type === 'Literal' && typeof a0.value === 'string' ? a0.value : null)
    } else if (step.method === 'should' || step.method === 'and') {
      hasExplicitAssertion = true
      const a0 = step.call.arguments[0] as TSESTree.Node | undefined
      const a1 = step.call.arguments[1] ? unwrapTs(step.call.arguments[1] as TSESTree.Node) : undefined
      const a2 = step.call.arguments[2] ? unwrapTs(step.call.arguments[2] as TSESTree.Node) : undefined
      if (a0 && (a0.type === 'ArrowFunctionExpression' || a0.type === 'FunctionExpression')) {
        const res = extractStatusFromExpectBlock(a0.body as TSESTree.Node, source)
        if (res.status !== null && status === null) status = res.status
        if (res.assertsBodyOrOther) hasBodyAssertion = true
        if (res.hasErrorStatus) hasErrorStatus = true
        if (res.hasSuccessStatus) hasSuccessStatus = true
      } else if (a0?.type === 'Literal' && typeof a0.value === 'string') {
        const chainer = a0.value
        const isNegated = chainer.startsWith('not.')
        const isTopLevelStatusIts =
          itsPath.length === 1 && itsPath[0] !== null && /^(status|statusCode)$/i.test(itsPath[0])
        if (isTopLevelStatusIts) {
          if (!isNegated && CY_EQ_CHAINER_RE.test(chainer) && a1?.type === 'Literal' && isValidHttpStatus(a1.value)) {
            if (status === null) status = a1.value
            if (a1.value >= 200 && a1.value < 300) hasSuccessStatus = true
            if (a1.value >= 400 && a1.value < 600) hasErrorStatus = true
          } else if (!isNegated && CY_ONE_OF_CHAINER_RE.test(chainer)) {
            const nums = numericArrayLiteral(a1)
            const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
            if (rep !== null) {
              if (status === null) status = rep
              if (rep >= 200 && rep < 300) hasSuccessStatus = true
              if (rep >= 400 && rep < 600) hasErrorStatus = true
            }
          }
        } else if (
          itsPath.length === 0 &&
          /^(?:not\.)?have\.(?:a\.)?property$/.test(chainer) &&
          a1?.type === 'Literal' &&
          typeof a1.value === 'string' &&
          /^(status|statusCode)$/i.test(a1.value)
        ) {
          if (!isNegated && a2?.type === 'Literal' && isValidHttpStatus(a2.value)) {
            if (status === null) status = a2.value
            if (a2.value >= 200 && a2.value < 300) hasSuccessStatus = true
            if (a2.value >= 400 && a2.value < 600) hasErrorStatus = true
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

  walkActiveTests(ast, { includeSpecify: true }, callNode => {
    const testName = getTestTitle(callNode.arguments[0] as TSESTree.Node | undefined)
    const callback = getTestCallback(callNode)
    if (testName === null || !callback) return

    const parents = buildParentMap(callback.body as TSESTree.Node)
    const reqs: CyRequestCall[] = []

    simpleTraverse(callback.body as TSESTree.Node, {
      enter(inner) {
        if (inner.type !== 'CallExpression' || !isCyCall(inner, 'request')) return
        const req = parseCyRequestCall(inner, parents, source)
        if (req) reqs.push(req)
      }
    })

    const callsForCtx = reqs.map(r => ({
      node: r.node,
      topNode: r.chainCalls.at(-1)?.call ?? r.node,
      optionsText: r.optionsText,
    }))

    for (let idx = 0; idx < reqs.length; idx++) {
      const req = reqs[idx]
      const analyzed = analyzeCyRequestChain(req, source)
      const contextText = extractCallContext(callsForCtx[idx], callback.body as TSESTree.Node, source, callsForCtx)
      const kinds = classifyOutcome({
        status: analyzed.status,
        scenarioName: testName,
        contextText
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

  return out
}

export function countCypressTests(ast: TSESTree.Program): number {
  return countTestsInAst(ast, { includeSpecify: true })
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
  callbackBody: TSESTree.BlockStatement | TSESTree.Expression,
  source: string,
  tsIndex?: TsProjectIndex,
  fileReceiverTypes?: Map<string, string>
): { noAssertionIssue: Issue | null; statusOnlyIssue: Issue | null } {
  const parents = buildParentMap(callbackBody as TSESTree.Node)
  const testLine = testNode.loc?.start.line ?? 0
  const receiverTypes = tsIndex ? new Map<string, string>(fileReceiverTypes) : undefined
  if (tsIndex && receiverTypes) {
    for (const [k, v] of extractReceiverTypes(callbackBody)) receiverTypes.set(k, v)
  }

  let hasAssertion = false
  let callsProjectCode = false
  let hasHelperAssertion = false
  const resolvedNone: string[] = []
  let firstVisitPos: number | null = null
  const nonRequestShouldPositions: number[] = []
  let hasNonStatusExpect = false
  let hasErrorStatusExpect = false
  const cyRequests: CyRequestCall[] = []

  simpleTraverse(callbackBody as TSESTree.Node, {
    enter(inner) {
      if (inner.type === 'MemberExpression') {
        if (unwrapExpectPropertyAssertion(inner)) hasAssertion = true
        return
      }
      if (inner.type !== 'CallExpression') return
      const callee = inner.callee
      const pos = inner.range?.[0] ?? 0

      if (isCyCall(inner, 'visit')) {
        if (firstVisitPos === null || pos < firstVisitPos) firstVisitPos = pos
      }

      if (isCyCall(inner, 'request')) {
        if (inner.arguments.length > 0 && !cyRequestFailOnStatusCodeFalse(inner)) {
          hasAssertion = true
        }
        const req = parseCyRequestCall(inner, parents, source)
        if (req) cyRequests.push(req)
      }

      // .should(...), .and(...), built-in asserting Cypress commands (terminal cy.contains / cy.findBy*), and custom cy.* commands
      const root = rootIdentifierName(inner)
      if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
        const prop = callee.property.name
        if (prop === 'should' || prop === 'and') {
          hasAssertion = true
          if (!isOnCyRequestChain(inner)) {
            nonRequestShouldPositions.push(pos)
          }
        } else if (root === 'cy') {
          if (prop === 'contains' || CY_FIND_BY_RE.test(prop)) {
            if (!isChainedIntoActionCommand(inner, parents)) {
              hasAssertion = true
              if (!isOnCyRequestChain(inner)) {
                nonRequestShouldPositions.push(pos)
              }
            }
          } else if (!CYPRESS_NON_ASSERTING_COMMANDS.has(prop)) {
            if (ASSERTING_HELPER.test(prop) || NAMED_ASSERTERS.has(prop)) {
              hasAssertion = true
              hasHelperAssertion = true
            } else {
              callsProjectCode = true
            }
          }
        }
      }

      // expect(...) matcher or assert(...) / assert.<method>(...)
      if (root === 'assert' || isExpectAssertionCall(inner)) {
        hasAssertion = true
      }

      // Asserting helpers / Page Objects (exclude Cypress built-in `cy` chains like `.should()`)
      const leaf = calleeLeaf(inner)
      const isAssertingName = Boolean(leaf && (ASSERTING_HELPER.test(leaf) || NAMED_ASSERTERS.has(leaf)))
      if (leaf && !CYPRESS_BUILTIN_ROOTS.has(root ?? '')) {
        if (tsIndex && receiverTypes) {
          let cls: string | null = null
          let label = `${leaf}()`
          if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier') {
            cls = receiverTypes.get(callee.object.name) ?? (/^[A-Z]/.test(callee.object.name) ? callee.object.name : null)
            label = `${callee.object.name}.${leaf}()`
          } else if (callee.type === 'MemberExpression' && callee.object.type === 'NewExpression' && callee.object.callee.type === 'Identifier') {
            cls = callee.object.callee.name
            label = `${cls}.${leaf}()`
          }
          const verdict = tsIndex.asserts(cls, leaf)
          if (verdict === 'yes' || (verdict === 'unknown' && isAssertingName)) {
            hasAssertion = true
            hasHelperAssertion = true
          } else if (verdict === 'no') {
            resolvedNone.push(label)
          }
        } else if (isAssertingName) {
          hasAssertion = true
          hasHelperAssertion = true
        }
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
    let message: string
    if (resolvedNone.length > 0) {
      const shown = [...new Set(resolvedNone)].slice(0, 3).join(', ')
      message = `Test "${testName}" has no assertion, and none of the project methods it calls (${shown}) contains one`
    } else if (callsProjectCode) {
      message = `Test "${testName}" has no visible assertion — it only calls helpers/page objects; verify they assert, or add a .should() / expect()`
    } else {
      message = `Test "${testName}" has no assertions — it will always pass`
    }
    noAssertionIssue = {
      rule: 'no-assertion',
      severity: callsProjectCode ? 'warning' : 'critical',
      message,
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
  filePath: string,
  tsIndex?: TsProjectIndex
): { issues: Issue[]; endpoints: EndpointCoverage[]; testCount: number } {
  const ast = tsIndex?.getParsed?.(filePath) ?? parse(source, {
    loc: true,
    range: true,
    jsx: isJsxFile(filePath)
  })
  const fileReceiverTypes = tsIndex ? extractReceiverTypes(ast) : undefined

  const issues: Issue[] = []

  // Per-node rules: cy.wait(number), helper sleeps, tautological assertions, swallowed errors — pruning skipped suites
  traverseActiveAst(ast, (node, parent) => {
    // cy.wait(numberLiteral) -> no-hard-wait (excludes cy.wait('@alias'), cy.wait(['@a']), variables)
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' &&
      node.callee.property.type === 'Identifier' &&
      node.callee.property.name === 'wait' &&
      rootIdentifierName(node) === 'cy'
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
    issues.push(...swallowedError(node, parent, source))
  })

  // Per-test Cypress no-assertion and status-only-success (pruning skipped suites & skipped tests)
  walkActiveTests(ast, { includeSpecify: true }, callNode => {
    const testName = getTestTitle(callNode.arguments[0] as TSESTree.Node | undefined)
    const callback = getTestCallback(callNode)
    if (testName !== null && callback) {
      const { noAssertionIssue, statusOnlyIssue } = inspectCypressTest(
        callNode,
        testName,
        callback.body,
        source,
        tsIndex,
        fileReceiverTypes
      )
      if (noAssertionIssue) issues.push(noAssertionIssue)
      if (statusOnlyIssue) issues.push(statusOnlyIssue)
    }
  })

  // Source-level rules
  issues.push(...commentedOutAssertion(source))

  // Test-level shared rules (`vacuous-loop-assertion` across it(), test(), and specify())
  const testCases = extractTestCases(ast, source, { includeSpecify: true, includeChaiLoopAsserts: true })
  for (const tc of testCases) {
    issues.push(...vacuousLoopAssertion(tc))
  }

  const endpoints = extractCypressEndpoints(source, filePath, ast)
  const testCount = countCypressTests(ast)

  return { issues, endpoints, testCount }
}

import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { EndpointCoverage, Issue } from '../types.js'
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
import { extractReceiverTypes, extractTestCases, getTestCallback, type PlaywrightTestCase } from './playwright-model.js'
import {
  OBJECT_MATCHERS,
  STATUS_MATCHERS,
  getStatusFromObjectExpr,
  isBodyStatusNode,
  isOkTrueAssertion,
  isPayloadSubject,
  isValidHttpStatus,
} from './http-status-match.js'
import { isJsxFile } from './jsx.js'
import type { TsProjectIndex } from './ts-project.js'
import {
  countTestsInAst,
  getTestTitle,
  sliceRange,
  traverseActiveAst,
  unwrapExpectChain,
  unwrapTs,
  walkActiveTests,
} from './ts-ast-utils.js'
import {
  type SupertestExpectInfo,
  collectHttpBindings,
  extractEndpointsFromTestBody,
  extractVitestEndpoints,
  hasHttpApiCall,
} from './vitest-http.js'

export { extractVitestEndpoints, hasHttpApiCall }

function augmentTestCaseForVitest(
  tc: PlaywrightTestCase,
  callbackBody: TSESTree.BlockStatement | TSESTree.Expression,
  supertestExpects: SupertestExpectInfo[],
  endpoints: EndpointCoverage[],
  statusAssertKeys: ReadonlySet<string>,
  source: string
): void {
  // 0) Mark assertions whose subject resolves to a bound HTTP status/ok variable (e.g. `const { status: code } = await fetch(...)`)
  if (statusAssertKeys.size > 0) {
    for (const a of tc.asserts) {
      if (a.rangeKey && statusAssertKeys.has(a.rangeKey)) {
        a.isStatusSubject = true
      }
    }
  }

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

  // 2) Augment from extracted endpoint status bindings (covers destructured `{ status: code }` / aliased status vars)
  for (const ep of endpoints) {
    if (typeof ep.status !== 'number') continue
    if (ep.status >= 200 && ep.status < 300) tc.hasSuccessStatusAssertion = true
    if (ep.status >= 400 && ep.status < 600) {
      tc.hasErrorStatusAssertion = true
      tc.hasErrorPattern = true
    }
  }

  // 3) Augment with fetch `expect(res.ok).toBe(true)` / `toEqual(true)` / `toBeTruthy()` (excluding payload `res.data.ok`),
  //    optional-chaining status checks (`err.response?.status`), and `.rejects.toMatchObject({ response: { status: 4xx } })`
  simpleTraverse(callbackBody as TSESTree.Node, {
    enter(inner) {
      if (
        inner.type !== 'CallExpression' ||
        inner.callee.type !== 'MemberExpression' ||
        inner.callee.property.type !== 'Identifier'
      ) return

      const matcher = inner.callee.property.name
      const chain = unwrapExpectChain(inner.callee.object as TSESTree.Node)
      if (!chain || chain.negated) return

      const subjectText = sliceRange(source, chain.subject)
      const arg0 = inner.arguments[0] ? unwrapTs(inner.arguments[0] as TSESTree.Node) : undefined
      const line = inner.loc?.start.line ?? 0

      if (isOkTrueAssertion(chain.subject, matcher, arg0, source, { requireMethodCall: false })) {
        tc.hasSuccessStatusAssertion = true
      }

      if (
        STATUS_MATCHERS.has(matcher) &&
        !isBodyStatusNode(chain.subject) &&
        /status/i.test(subjectText) &&
        arg0?.type === 'Literal' &&
        isValidHttpStatus(arg0.value)
      ) {
        if (arg0.value >= 200 && arg0.value < 300) tc.hasSuccessStatusAssertion = true
        if (arg0.value >= 400 && arg0.value < 600) tc.hasErrorStatusAssertion = true
      }

      if (OBJECT_MATCHERS.has(matcher) && !isPayloadSubject(chain.subject) && arg0?.type === 'ObjectExpression') {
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
  mode: 'api' | 'unit' = 'api',
  tsIndex?: TsProjectIndex
): { issues: Issue[]; endpoints: EndpointCoverage[]; testCount: number } {
  const ast = tsIndex?.getParsed?.(filePath) ?? parse(source, {
    loc: true,
    range: true,
    jsx: isJsxFile(filePath)
  })
  const fileReceiverTypes = tsIndex ? extractReceiverTypes(ast) : undefined

  const bindings = collectHttpBindings(ast)
  const testDataByNode = new Map<
    TSESTree.CallExpression,
    {
      endpoints: EndpointCoverage[]
      supertestExpects: SupertestExpectInfo[]
      statusAssertKeys: Set<string>
      body: TSESTree.BlockStatement | TSESTree.Expression
    }
  >()
  const testDataByRange = new Map<
    string,
    {
      endpoints: EndpointCoverage[]
      supertestExpects: SupertestExpectInfo[]
      statusAssertKeys: Set<string>
      body: TSESTree.BlockStatement | TSESTree.Expression
    }
  >()
  const endpoints: EndpointCoverage[] = []
  const issues: Issue[] = []

  // Precompute per-test HTTP endpoints, Supertest .expect() chains, and active-test no-assertion checks
  walkActiveTests(ast, { includeSpecify: false }, callNode => {
    const testName = getTestTitle(callNode.arguments[0] as TSESTree.Node | undefined)
    const callback = getTestCallback(callNode)
    if (testName !== null && callback) {
      const extracted = extractEndpointsFromTestBody(callback.body, testName, source, filePath, bindings)
      const entry = { ...extracted, body: callback.body }
      testDataByNode.set(callNode, entry)
      if (callNode.range) testDataByRange.set(`${callNode.range[0]}:${callNode.range[1]}`, entry)
      if (mode === 'api') endpoints.push(...extracted.endpoints)
    }

    const noAssertHits = noAssertion(callNode, tsIndex, fileReceiverTypes)
    if (noAssertHits.length > 0) {
      const hasSupertestExpect = (testDataByNode.get(callNode)?.supertestExpects.length ?? 0) > 0
      if (!hasSupertestExpect) issues.push(...noAssertHits)
    }
  })

  // Per-node rules (excluding Playwright-DOM-specific rules), pruning skipped describe suites
  traverseActiveAst(ast, (node, parent) => {
    issues.push(...tautologicalAssertion(node))
    issues.push(...broadStatusAssertion(node))
    issues.push(...swallowedError(node, parent, source))
  })

  // Source-level rules
  issues.push(...commentedOutAssertion(source))

  // Test-level rules
  const testCases = extractTestCases(ast, source, { includeSpecify: false })
  for (const tc of testCases) {
    const testMeta = tc.rangeKey ? testDataByRange.get(tc.rangeKey) : undefined
    if (testMeta) {
      augmentTestCaseForVitest(tc, testMeta.body, testMeta.supertestExpects, testMeta.endpoints, testMeta.statusAssertKeys, source)
    }
    issues.push(...weakAssertionOnly(tc))
    issues.push(...nameBodyMismatch(tc))
    issues.push(...vacuousLoopAssertion(tc))
    if (mode === 'api') {
      issues.push(...statusOnlySuccess(tc, endpoints.some(c => c.scenarioName === tc.name), tsIndex, fileReceiverTypes))
    }
  }

  // File-level rules
  if (mode === 'api' && testCases.length > 0) {
    issues.push(...happyPathOnly(testCases, filePath, endpoints))
  }

  const testCount = countTestsInAst(ast, { includeSpecify: false })

  return { issues, endpoints, testCount }
}

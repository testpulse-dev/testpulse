import { parse, type TSESTree } from '@typescript-eslint/typescript-estree'
import type { EndpointCoverage, Issue } from '../types.js'
import { noHardWait } from '../rules/no-hard-wait.js'
import { noAssertion } from '../rules/no-assertion.js'
import { noCssSelector } from '../rules/no-css-selector.js'
import { noGenericName } from '../rules/no-generic-name.js'
import { missingAwait } from '../rules/missing-await.js'
import { playwrightTestOnly } from '../rules/playwright-test-only.js'
import { playwrightConditionalInTest } from '../rules/playwright-conditional-in-test.js'
import { playwrightHardcodedTimeout } from '../rules/playwright-hardcoded-timeout.js'
import { tautologicalAssertion } from '../rules/tautological-assertion.js'
import { swallowedError } from '../rules/swallowed-error.js'
import { commentedOutAssertion } from '../rules/commented-out-assertion.js'
import { weakAssertionOnly } from '../rules/weak-assertion-only.js'
import { snapshotOnly } from '../rules/snapshot-only.js'
import { happyPathOnly } from '../rules/happy-path-only.js'
import { nameBodyMismatch } from '../rules/name-body-mismatch.js'
import { statusOnlySuccess } from '../rules/status-only-success.js'
import { vacuousLoopAssertion } from '../rules/vacuous-loop-assertion.js'
import { copyPasteVariant } from '../rules/copy-paste-variant.js'
import { broadStatusAssertion } from '../rules/broad-status-assertion.js'
import { overmockedE2e } from '../rules/overmocked-e2e.js'
import { countPlaywrightTests, extractReceiverTypes, extractTestCases } from './playwright-model.js'
import { extractPlaywrightEndpoints } from './playwright-api.js'
import { isJsxFile } from './jsx.js'
import { isSkippedDescribeCall } from './ts-ast-utils.js'
import type { TsProjectIndex } from './ts-project.js'

const SKIP_AST_KEYS = new Set(['parent', 'loc', 'range', 'tokens', 'comments'])

function isAstNode(val: unknown): val is TSESTree.Node {
  return typeof val === 'object' && val !== null && typeof (val as { type?: unknown }).type === 'string'
}

function traverseActiveAst(
  root: TSESTree.Node,
  enter: (node: TSESTree.Node, parent: TSESTree.Node | undefined) => void
): void {
  const visit = (node: TSESTree.Node, parent: TSESTree.Node | undefined): void => {
    if (isSkippedDescribeCall(node)) return
    enter(node, parent)
    const record = node as unknown as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (SKIP_AST_KEYS.has(key)) continue
      const child = record[key]
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) visit(item, node)
        }
      } else if (isAstNode(child)) {
        visit(child, node)
      }
    }
  }
  visit(root, undefined)
}

export interface PlaywrightParseOutput {
  issues: Issue[]
  endpoints: EndpointCoverage[]
  testCount: number
}

export function parsePlaywrightDetailed(
  source: string,
  filePath: string,
  tsIndex?: TsProjectIndex
): PlaywrightParseOutput {
  const ast = tsIndex?.getParsed?.(filePath) ?? parse(source, {
    loc: true,
    range: true,
    jsx: isJsxFile(filePath),
  })

  const fileReceiverTypes = extractReceiverTypes(ast)
  const issues: Issue[] = []

  // Per-node rules — run on every active AST node, pruning entire skipped-describe subtrees
  traverseActiveAst(ast, (node, parent) => {
    issues.push(...noHardWait(node))
    issues.push(...noAssertion(node, tsIndex, fileReceiverTypes))
    issues.push(...noCssSelector(node))
    issues.push(...noGenericName(node))
    issues.push(...missingAwait(node, parent))
    issues.push(...playwrightTestOnly(node))
    issues.push(...playwrightConditionalInTest(node))
    issues.push(...playwrightHardcodedTimeout(node))
    issues.push(...tautologicalAssertion(node))
    issues.push(...broadStatusAssertion(node))
    issues.push(...overmockedE2e(node))
    issues.push(...swallowedError(node, parent, source))
  })

  // Source-level rules (regex on raw text)
  issues.push(...commentedOutAssertion(source))

  // Test-level rules — need TestCase model (reuse single AST)
  const testCases = extractTestCases(ast, source)
  const apiCalls = extractPlaywrightEndpoints(source, filePath, ast)
  for (const tc of testCases) {
    issues.push(...weakAssertionOnly(tc))
    issues.push(...snapshotOnly(tc))
    issues.push(...nameBodyMismatch(tc))
    issues.push(...vacuousLoopAssertion(tc))
    issues.push(...statusOnlySuccess(tc, apiCalls.some(c => c.scenarioName === tc.name), tsIndex, fileReceiverTypes))
  }

  // File-level rules — need all test cases at once
  if (testCases.length > 0) {
    issues.push(...happyPathOnly(testCases, filePath, apiCalls))
    issues.push(...copyPasteVariant(testCases, filePath))
  }

  return { issues, endpoints: apiCalls, testCount: countPlaywrightTests(ast) }
}

export function parsePlaywright(source: string, filePath: string, tsIndex?: TsProjectIndex): Issue[] {
  return parsePlaywrightDetailed(source, filePath, tsIndex).issues
}

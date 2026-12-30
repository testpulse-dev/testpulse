import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { Issue } from '../types.js'
import type { TsProjectIndex } from '../parsers/ts-project.js'
import { extractReceiverTypes, getTestCallback } from '../parsers/playwright-model.js'
import {
  getTestTitle,
  isExpectAssertionCall,
  isTestCall,
  rootIdentifierName,
  unwrapExpectPropertyAssertion,
  walkActiveTests,
} from '../parsers/ts-ast-utils.js'

function calleeLeafName(call: TSESTree.CallExpression): string | null {
  const c = call.callee
  if (c.type === 'Identifier') return c.name
  if (c.type === 'MemberExpression' && c.property.type === 'Identifier') return c.property.name
  return null
}

// Helpers that assert on the caller's behalf (page objects, custom matchers) and Playwright waits that fail on timeout.
// Boundary after the prefix: expectFoo / assert_bar count, expectedFoo / checkout / check() / waitForTimeout() do not.
const ASSERTING_HELPER = /^(expect|assert|verify|ensure|should)([A-Z_]|$)|^to(Be|Have|Contain|Equal|Match)([A-Z_]|$)|^waitFor(?!Timeout\b)/
const PLAYWRIGHT_WAITS = /^waitFor(?!Timeout\b)/
const NAMED_ASSERTERS = new Set(['toPass'])

/** Receivers that are Playwright/JS built-ins: a test using only these has nowhere to hide an assertion. */
const BUILTIN_ROOTS = new Set(['page', 'request', 'context', 'browser', 'test', 'expect', 'fetch', 'console', 'Math', 'JSON', 'Date', 'Promise', 'Object', 'Array', 'String', 'Number'])

/** True when the body calls into project code (page objects, helpers) that could assert on its own. */
function callsProjectCode(body: TSESTree.Node): boolean {
  let found = false
  simpleTraverse(body, {
    enter(node) {
      if (found || node.type !== 'CallExpression') return
      const root = rootIdentifierName(node)
      if (root && !BUILTIN_ROOTS.has(root)) found = true
    }
  })
  return found
}

function hasAssertionCall(body: TSESTree.Node): boolean {
  let found = false
  simpleTraverse(body, {
    enter(node) {
      if (found) return
      if (node.type === 'MemberExpression') {
        if (unwrapExpectPropertyAssertion(node)) found = true
        return
      }
      if (node.type !== 'CallExpression') return
      const root = rootIdentifierName(node)
      if (root === 'assert') { found = true; return }
      if (root === 'expect') {
        if (isExpectAssertionCall(node)) found = true
        return
      }
      const leaf = calleeLeafName(node)
      if (leaf && (ASSERTING_HELPER.test(leaf) || NAMED_ASSERTERS.has(leaf))) found = true
    }
  })
  return found
}

function evaluateWithIndex(
  callback: TSESTree.Node,
  body: TSESTree.Node,
  tsIndex: TsProjectIndex,
  fileReceiverTypes?: Map<string, string>
): { asserting: boolean; resolvedNone: string[] } {
  const receiverTypes = new Map<string, string>(fileReceiverTypes)
  for (const [k, v] of extractReceiverTypes(callback)) receiverTypes.set(k, v)

  let asserting = false
  const resolvedNone: string[] = []

  simpleTraverse(body, {
    enter(node) {
      if (asserting) return
      if (node.type === 'MemberExpression') {
        if (unwrapExpectPropertyAssertion(node)) asserting = true
        return
      }
      if (node.type !== 'CallExpression') return
      const root = rootIdentifierName(node)
      if (root === 'assert') { asserting = true; return }
      if (root === 'expect') {
        if (isExpectAssertionCall(node)) asserting = true
        return
      }
      const leaf = calleeLeafName(node)
      if (leaf && (NAMED_ASSERTERS.has(leaf) || PLAYWRIGHT_WAITS.test(leaf))) { asserting = true; return }

      const isAssertingName = Boolean(leaf && ASSERTING_HELPER.test(leaf))
      const c = node.callee

      if (c.type === 'Identifier') {
        if (BUILTIN_ROOTS.has(c.name)) return
        const verdict = tsIndex.asserts(null, c.name)
        if (verdict === 'yes' || (verdict === 'unknown' && isAssertingName)) {
          asserting = true
        } else if (verdict === 'no') {
          resolvedNone.push(`${c.name}()`)
        }
        return
      }

      if (c.type === 'MemberExpression' && c.property.type === 'Identifier') {
        const method = c.property.name
        if (c.object.type === 'Identifier') {
          if (BUILTIN_ROOTS.has(c.object.name)) {
            if (isAssertingName) asserting = true
            return
          }
          const cls = receiverTypes.get(c.object.name) ?? (/^[A-Z]/.test(c.object.name) ? c.object.name : null)
          const verdict = tsIndex.asserts(cls, method)
          if (verdict === 'yes' || (verdict === 'unknown' && isAssertingName)) {
            asserting = true
          } else if (verdict === 'no') {
            resolvedNone.push(`${c.object.name}.${method}()`)
          }
          return
        }

        if (c.object.type === 'NewExpression' && c.object.callee.type === 'Identifier') {
          const cls = c.object.callee.name
          const verdict = tsIndex.asserts(cls, method)
          if (verdict === 'yes' || (verdict === 'unknown' && isAssertingName)) {
            asserting = true
          } else if (verdict === 'no') {
            resolvedNone.push(`${cls}.${method}()`)
          }
          return
        }

        if (root && BUILTIN_ROOTS.has(root)) {
          if (isAssertingName) asserting = true
          return
        }

        const verdict = tsIndex.asserts(null, method)
        if (verdict === 'yes' || (verdict === 'unknown' && isAssertingName)) {
          asserting = true
        } else if (verdict === 'no') {
          resolvedNone.push(`${method}()`)
        }
      }
    }
  })

  return { asserting, resolvedNone }
}

const handledByProgram = new WeakSet<TSESTree.CallExpression>()

function checkTestNoAssertion(
  call: TSESTree.CallExpression,
  tsIndex?: TsProjectIndex,
  fileReceiverTypes?: Map<string, string>
): Issue[] {
  const callback = getTestCallback(call)
  if (!callback) return []

  const title = getTestTitle(call.arguments[0] as TSESTree.Node | undefined)
  const label = title !== null ? ` "${title}"` : ''

  if (tsIndex) {
    const check = evaluateWithIndex(callback, callback.body, tsIndex, fileReceiverTypes)
    if (check.asserting) return []
    const helperDriven = check.resolvedNone.length > 0 || callsProjectCode(callback.body)
    let message: string
    if (check.resolvedNone.length > 0) {
      const shown = [...new Set(check.resolvedNone)].slice(0, 3).join(', ')
      message = `Test${label} has no assertion, and none of the project methods it calls (${shown}) contains one`
    } else if (helperDriven) {
      message = `Test${label} has no visible assertion — it only calls helpers/page objects; verify they assert, or add an expect()`
    } else {
      message = `Test${label} has no assertions — it will always pass`
    }
    return [{
      rule: 'no-assertion',
      severity: helperDriven ? 'warning' : 'critical',
      message,
      line: call.loc?.start.line ?? 0,
      category: 'ai-slop',
      suggestion: 'Add at least one expect() that verifies the behaviour described in the test name'
    }]
  }

  if (!hasAssertionCall(callback.body)) {
    const helperDriven = callsProjectCode(callback.body)
    return [{
      rule: 'no-assertion',
      severity: helperDriven ? 'warning' : 'critical',
      message: helperDriven
        ? `Test${label} has no visible assertion — it only calls helpers/page objects; verify they assert, or add an expect()`
        : `Test${label} has no assertions — it will always pass`,
      line: call.loc?.start.line ?? 0,
      category: 'ai-slop',
      suggestion: 'Add at least one expect() that verifies the behaviour described in the test name'
    }]
  }
  return []
}

export function noAssertion(
  node: TSESTree.Node,
  tsIndex?: TsProjectIndex,
  fileReceiverTypes?: Map<string, string>
): Issue[] {
  if (node.type === 'Program') {
    simpleTraverse(node, {
      enter(n) {
        if (n.type === 'CallExpression' && isTestCall(n, { includeSpecify: false })) {
          handledByProgram.add(n)
        }
      }
    })
    const issues: Issue[] = []
    walkActiveTests(node, { includeSpecify: false }, call => {
      issues.push(...checkTestNoAssertion(call, tsIndex, fileReceiverTypes))
    })
    return issues
  }
  if (node.type !== 'CallExpression' || handledByProgram.has(node)) return []
  if (!isTestCall(node, { includeSpecify: false })) return []
  return checkTestNoAssertion(node, tsIndex, fileReceiverTypes)
}

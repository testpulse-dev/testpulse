import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { Issue } from '../types.js'
import type { TsProjectIndex } from '../parsers/ts-project.js'
import { extractReceiverTypes, getTestCallback } from '../parsers/playwright-model.js'

/** Root identifier of a call/member chain: expect.poll(...).toBe -> "expect". */
function rootName(node: TSESTree.Node): string | null {
  let cur: TSESTree.Node = node
  for (let i = 0; i < 20; i++) {
    if (cur.type === 'CallExpression') cur = cur.callee as TSESTree.Node
    else if (cur.type === 'MemberExpression') cur = cur.object as TSESTree.Node
    else if (cur.type === 'AwaitExpression') cur = cur.argument
    else break
  }
  return cur.type === 'Identifier' ? cur.name : null
}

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
const BUILTIN_ROOTS = new Set(['page', 'request', 'context', 'browser', 'test', 'expect', 'console', 'Math', 'JSON', 'Date', 'Promise', 'Object', 'Array', 'String', 'Number'])

/** True when the body calls into project code (page objects, helpers) that could assert on its own. */
function callsProjectCode(body: TSESTree.BlockStatement): boolean {
  let found = false
  simpleTraverse(body as TSESTree.Node, {
    enter(node) {
      if (found || node.type !== 'CallExpression') return
      const root = rootName(node)
      if (root && !BUILTIN_ROOTS.has(root)) found = true
    }
  })
  return found
}

function hasAssertionCall(body: TSESTree.BlockStatement): boolean {
  let found = false
  simpleTraverse(body as TSESTree.Node, {
    enter(node) {
      if (found || node.type !== 'CallExpression') return
      const root = rootName(node)
      if (root === 'expect' || root === 'assert') { found = true; return }
      const leaf = calleeLeafName(node)
      if (leaf && (ASSERTING_HELPER.test(leaf) || NAMED_ASSERTERS.has(leaf))) found = true
    }
  })
  return found
}

function evaluateWithIndex(
  callback: TSESTree.Node,
  body: TSESTree.BlockStatement,
  tsIndex: TsProjectIndex,
  fileReceiverTypes?: Map<string, string>
): { asserting: boolean; resolvedNone: string[] } {
  const receiverTypes = new Map<string, string>(fileReceiverTypes)
  for (const [k, v] of extractReceiverTypes(callback)) receiverTypes.set(k, v)

  let asserting = false
  const resolvedNone: string[] = []

  simpleTraverse(body as TSESTree.Node, {
    enter(node) {
      if (asserting || node.type !== 'CallExpression') return
      const root = rootName(node)
      if (root === 'expect' || root === 'assert') { asserting = true; return }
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

export function noAssertion(
  node: TSESTree.Node,
  tsIndex?: TsProjectIndex,
  fileReceiverTypes?: Map<string, string>
): Issue[] {
  if (
    node.type !== 'CallExpression' ||
    node.callee.type !== 'Identifier' ||
    !['test', 'it'].includes(node.callee.name)
  ) return []

  const callback = getTestCallback(node)
  if (!callback) return []

  const name = node.arguments[0]
  const label = name?.type === 'Literal' && typeof name.value === 'string' ? ` "${name.value}"` : ''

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
      line: node.loc?.start.line ?? 0,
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
      line: node.loc?.start.line ?? 0,
      category: 'ai-slop',
      suggestion: 'Add at least one expect() that verifies the behaviour described in the test name'
    }]
  }
  return []
}

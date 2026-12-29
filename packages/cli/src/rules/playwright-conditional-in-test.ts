import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { Issue } from '../types.js'
import { getTestCallback } from '../parsers/playwright-model.js'

function isTestCall(node: TSESTree.Node): boolean {
  if (node.type !== 'CallExpression') return false
  const callee = node.callee
  if (callee.type === 'Identifier') return callee.name === 'test' || callee.name === 'it'
  if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.property.type === 'Identifier') {
    return (callee.object.name === 'test' || callee.object.name === 'it') &&
      (callee.property.name === 'only' || callee.property.name === 'skip' || callee.property.name === 'fixme')
  }
  return false
}

/** `if (!x) throw new Error(..)` narrows a type or fails fast; `if (cond) test.skip()` is Playwright's own conditional skip. */
function isGuardClause(stmt: TSESTree.IfStatement): boolean {
  if (stmt.alternate) return false
  const parts = stmt.consequent.type === 'BlockStatement' ? stmt.consequent.body : [stmt.consequent]
  if (parts.length === 0) return false
  return parts.every(p => {
    if (p.type === 'ThrowStatement' || p.type === 'ReturnStatement') return true
    if (p.type !== 'ExpressionStatement' || p.expression.type !== 'CallExpression') return false
    const c = p.expression.callee
    return c.type === 'MemberExpression' && c.object.type === 'Identifier' && c.object.name === 'test' &&
      c.property.type === 'Identifier' && ['skip', 'fixme', 'fail', 'slow'].includes(c.property.name)
  })
}

function collectTopLevelBranches(body: TSESTree.BlockStatement | TSESTree.Expression): Issue[] {
  if (body.type !== 'BlockStatement') return []
  const issues: Issue[] = []
  for (const stmt of body.body) {
    if (stmt.type === 'IfStatement') {
      if (isGuardClause(stmt)) continue
      issues.push({
        rule: 'playwright-conditional-in-test',
        severity: 'warning',
        message: `if statement inside a test body — tests should run deterministic steps; move conditional logic to fixtures or split into separate tests`,
        line: stmt.loc?.start.line ?? 0
      })
    } else if (stmt.type === 'SwitchStatement') {
      issues.push({
        rule: 'playwright-conditional-in-test',
        severity: 'warning',
        message: `switch inside a test body — tests should run deterministic steps; split into separate tests`,
        line: stmt.loc?.start.line ?? 0
      })
    }
  }
  return issues
}

export function playwrightConditionalInTest(node: TSESTree.Node): Issue[] {
  if (!isTestCall(node)) return []
  const fn = getTestCallback(node as TSESTree.CallExpression)
  if (!fn) return []
  return collectTopLevelBranches(fn.body)
}

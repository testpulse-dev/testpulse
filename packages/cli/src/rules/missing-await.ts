import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { Issue } from '../types.js'
import { unwrapTs } from '../parsers/ts-ast-utils.js'

const ASYNC_METHODS = new Set([
  'click', 'dblclick', 'fill', 'type', 'press', 'check', 'uncheck',
  'hover', 'focus', 'blur', 'selectOption', 'setInputFiles',
  'goto', 'reload', 'goBack', 'goForward',
  'waitForSelector', 'waitForURL', 'waitForLoadState', 'waitForResponse', 'waitForRequest',
  'screenshot', 'textContent', 'innerText', 'innerHTML',
  'getAttribute', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isChecked',
  'tap', 'dragTo', 'scrollIntoViewIfNeeded'
])

/** Methods that are also plain synchronous DOM/JS methods: only report them when the receiver is clearly Playwright. */
const DOM_AMBIGUOUS = new Set([
  'click', 'dblclick', 'fill', 'focus', 'blur', 'type', 'check', 'uncheck',
  'hover', 'press', 'getAttribute', 'scrollIntoViewIfNeeded',
  'reload', 'goBack', 'goForward',
  'goto', 'tap'
])
const LOCATOR_FACTORY = /^(locator|getBy\w+|frameLocator)$/
const PLAYWRIGHT_FACTORY = /^(locator|getBy\w+|frameLocator|newPage|contentFrame|mainFrame)$/
const PLAYWRIGHT_CHAIN = /^(first|last|nth|filter|and|or)$/
const PLAYWRIGHT_ROOT = /^(page|frame|popup|dialog|locator)$|(?:Page|Frame|Locator|Popup)$/
const BROWSER_EVALUATE_METHODS = new Set(['evaluate', 'evaluateAll', 'evaluateHandle', '$eval', '$$eval'])
const SKIP_AST_KEYS = new Set(['parent', 'loc', 'range', 'tokens', 'comments'])

type VarKind = 'pw' | 'non-pw' | 'unset'

export interface MissingAwaitContext {
  /** CallExpression nodes inside browser-context callbacks (`page.evaluate`, `locator.evaluate`, `$eval`, etc.). */
  browserEvalCalls: WeakSet<TSESTree.Node>
  /** Candidate DOM-ambiguous CallExpression nodes whose receiver root resolves to a non-shadowed Playwright var in scope. */
  playwrightVarCalls: WeakSet<TSESTree.Node>
}

/** Receiver chain: root identifier (or `this`), call/property names, optional chaining, and Playwright `.filter({ ... })` detection. */
function chainOf(node: TSESTree.Node): {
  root: string | null
  names: string[]
  optional: boolean
  hasPlaywrightFilter: boolean
} {
  const names: string[] = []
  let optional = false
  let hasPlaywrightFilter = false
  let current: TSESTree.Node = node
  for (;;) {
    if (current.type === 'CallExpression') {
      if (current.optional) optional = true
      if (
        current.callee.type === 'MemberExpression' &&
        current.callee.property.type === 'Identifier' &&
        current.callee.property.name === 'filter' &&
        current.arguments[0]?.type === 'ObjectExpression'
      ) {
        hasPlaywrightFilter = true
      }
      current = current.callee
      continue
    }
    if (current.type === 'MemberExpression') {
      if (current.optional) optional = true
      if (current.property.type === 'Identifier') names.push(current.property.name)
      current = current.object
      continue
    }
    if (current.type === 'TSNonNullExpression' || current.type === 'ChainExpression') { current = current.expression; continue }
    break
  }
  if (current.type === 'Identifier') return { root: current.name, names, optional, hasPlaywrightFilter }
  if (current.type === 'ThisExpression') return { root: 'this', names, optional, hasPlaywrightFilter }
  return { root: null, names, optional, hasPlaywrightFilter }
}

function looksLikePlaywright(receiver: TSESTree.Node, resolvedPlaywrightVar = false): boolean {
  const { root, names, optional, hasPlaywrightFilter } = chainOf(receiver)
  if (optional) return false // locators are never null: `el?.click()` is a DOM element
  if (hasPlaywrightFilter) return true
  if (root === 'this') return names.some(n => LOCATOR_FACTORY.test(n) || PLAYWRIGHT_ROOT.test(n))
  if (names.some(n => LOCATOR_FACTORY.test(n))) return true
  return root !== null && (PLAYWRIGHT_ROOT.test(root) || resolvedPlaywrightVar)
}

function isPlaywrightFactoryExpr(raw: TSESTree.Node, isKnownVar: (name: string) => boolean): boolean {
  const u = unwrapTs(raw)
  if (u.type !== 'CallExpression') return false
  const { root, names, optional } = chainOf(u)
  if (optional) return false
  if (names.some(n => PLAYWRIGHT_FACTORY.test(n))) return true
  if (
    root !== null &&
    (PLAYWRIGHT_ROOT.test(root) || isKnownVar(root)) &&
    names.some(n => PLAYWRIGHT_CHAIN.test(n))
  ) {
    return true
  }
  return false
}

function isAstNode(val: unknown): val is TSESTree.Node {
  return typeof val === 'object' && val !== null && typeof (val as { type?: unknown }).type === 'string'
}

function isNullishExpr(node: TSESTree.Node): boolean {
  const u = unwrapTs(node)
  return (u.type === 'Literal' && u.value === null) || (u.type === 'Identifier' && u.name === 'undefined')
}

function isBrowserEvaluateCall(node: TSESTree.CallExpression): boolean {
  return (
    node.callee.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.property.type === 'Identifier' &&
    BROWSER_EVALUATE_METHODS.has(node.callee.property.name)
  )
}

function isFunctionExpr(node: TSESTree.Node): boolean {
  const u = unwrapTs(node)
  return u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression'
}

function extractPatternNames(pattern: TSESTree.Node | null | undefined, out: string[]): void {
  if (!pattern) return
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name)
      return
    case 'AssignmentPattern':
      extractPatternNames(pattern.left, out)
      return
    case 'RestElement':
      extractPatternNames(pattern.argument, out)
      return
    case 'ArrayPattern':
      for (const el of pattern.elements) extractPatternNames(el, out)
      return
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        extractPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out)
      }
      return
  }
}

/**
 * Compute lexical Playwright variable scopes and browser-context evaluate callbacks in a single pass.
 * Function parameters and non-Playwright local bindings shadow outer Playwright variables of the same name.
 */
export function createMissingAwaitContext(root: TSESTree.Node): MissingAwaitContext {
  const browserEvalCalls = new WeakSet<TSESTree.Node>()
  const playwrightVarCalls = new WeakSet<TSESTree.Node>()
  const scopes: Array<Map<string, VarKind>> = [new Map()]

  const currentScope = () => scopes[scopes.length - 1]
  const lookup = (name: string): VarKind | undefined => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const hit = scopes[i].get(name)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  const isKnownPwVar = (name: string): boolean => lookup(name) === 'pw'
  const bindPattern = (pattern: TSESTree.Node | null | undefined, kind: VarKind) => {
    const names: string[] = []
    extractPatternNames(pattern, names)
    const scope = currentScope()
    for (const name of names) scope.set(name, kind)
  }

  const visitChildren = (node: TSESTree.Node, inBrowserEval: boolean): void => {
    const record = node as unknown as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (SKIP_AST_KEYS.has(key)) continue
      const child = record[key]
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) visit(item, inBrowserEval)
        }
      } else if (isAstNode(child)) {
        visit(child, inBrowserEval)
      }
    }
  }

  const visit = (node: TSESTree.Node, inBrowserEval: boolean): void => {
    switch (node.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        scopes.push(new Map())
        for (const param of node.params) {
          bindPattern(param, 'non-pw')
          if (param.type === 'AssignmentPattern') visit(param.right, inBrowserEval)
        }
        visit(node.body, inBrowserEval)
        scopes.pop()
        return
      }
      case 'BlockStatement': {
        scopes.push(new Map())
        for (const stmt of node.body) visit(stmt, inBrowserEval)
        scopes.pop()
        return
      }
      case 'SwitchStatement': {
        visit(node.discriminant, inBrowserEval)
        scopes.push(new Map())
        for (const c of node.cases) visit(c, inBrowserEval)
        scopes.pop()
        return
      }
      case 'ForStatement': {
        scopes.push(new Map())
        if (node.init) visit(node.init, inBrowserEval)
        if (node.test) visit(node.test, inBrowserEval)
        if (node.update) visit(node.update, inBrowserEval)
        visit(node.body, inBrowserEval)
        scopes.pop()
        return
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        visit(node.right, inBrowserEval)
        scopes.push(new Map())
        if (node.left.type === 'VariableDeclaration') {
          for (const decl of node.left.declarations) bindPattern(decl.id, 'non-pw')
        } else {
          bindPattern(node.left, 'non-pw')
        }
        visit(node.body, inBrowserEval)
        scopes.pop()
        return
      }
      case 'CatchClause': {
        scopes.push(new Map())
        bindPattern(node.param, 'non-pw')
        visit(node.body, inBrowserEval)
        scopes.pop()
        return
      }
      case 'VariableDeclarator': {
        if (node.init) visit(node.init, inBrowserEval)
        if (node.id.type === 'Identifier') {
          if (!node.init || isNullishExpr(node.init)) {
            currentScope().set(node.id.name, 'unset')
          } else {
            currentScope().set(node.id.name, isPlaywrightFactoryExpr(node.init, isKnownPwVar) ? 'pw' : 'non-pw')
          }
        } else {
          bindPattern(node.id, 'non-pw')
        }
        return
      }
      case 'AssignmentExpression': {
        if (node.operator === '=' && node.left.type === 'Identifier') {
          visit(node.right, inBrowserEval)
          const isPw = isPlaywrightFactoryExpr(node.right, isKnownPwVar)
          for (let i = scopes.length - 1; i >= 0; i--) {
            const existing = scopes[i].get(node.left.name)
            if (existing !== undefined) {
              if (existing === 'unset') scopes[i].set(node.left.name, isPw ? 'pw' : 'non-pw')
              else if (existing === 'pw' && !isPw) scopes[i].set(node.left.name, 'non-pw')
              return
            }
          }
          return
        }
        visitChildren(node, inBrowserEval)
        return
      }
      case 'CallExpression': {
        if (inBrowserEval) {
          browserEvalCalls.add(node)
        } else if (
          node.callee.type === 'MemberExpression' &&
          !node.callee.computed &&
          node.callee.property.type === 'Identifier' &&
          DOM_AMBIGUOUS.has(node.callee.property.name)
        ) {
          const { root: receiverRoot, optional } = chainOf(node.callee.object)
          if (!optional && receiverRoot !== null && isKnownPwVar(receiverRoot)) {
            playwrightVarCalls.add(node)
          }
        }
        if (isBrowserEvaluateCall(node)) {
          visit(node.callee, inBrowserEval)
          for (const arg of node.arguments) {
            visit(arg, inBrowserEval || isFunctionExpr(arg))
          }
          return
        }
        visitChildren(node, inBrowserEval)
        return
      }
      default: {
        if (
          node.type.startsWith('TS') &&
          node.type !== 'TSAsExpression' &&
          node.type !== 'TSTypeAssertion' &&
          node.type !== 'TSNonNullExpression' &&
          node.type !== 'TSSatisfiesExpression'
        ) {
          return
        }
        visitChildren(node, inBrowserEval)
      }
    }
  }

  visit(root, false)
  return { browserEvalCalls, playwrightVarCalls }
}

function isExpectCall(node: TSESTree.Node): boolean {
  let current: TSESTree.Node | undefined = node
  while (current) {
    if (current.type === 'CallExpression') {
      if (current.callee.type === 'Identifier' && current.callee.name === 'expect') return true
      current = current.callee
      continue
    }
    if (current.type === 'MemberExpression') {
      current = current.object
      continue
    }
    break
  }
  return false
}

export function missingAwait(
  node: TSESTree.Node,
  parent: TSESTree.Node | undefined,
  context?: MissingAwaitContext
): Issue[] {
  if (
    node.type !== 'CallExpression' ||
    node.callee.type !== 'MemberExpression' ||
    node.callee.property.type !== 'Identifier'
  ) {
    return []
  }

  const methodName = node.callee.property.name
  if (!ASYNC_METHODS.has(methodName)) return []

  if (context?.browserEvalCalls.has(node)) return []
  if (isExpectCall(node.callee.object)) return []

  // Only a call whose result is thrown away is a missing await. A promise that is assigned (`const p = page.waitForResponse(..)`),
  // put in `Promise.all([...])`, passed on, returned or chained is consumed somewhere else.
  if (parent?.type !== 'ExpressionStatement') return []
  if (DOM_AMBIGUOUS.has(methodName) && !looksLikePlaywright(node.callee.object, Boolean(context?.playwrightVarCalls.has(node)))) {
    return []
  }

  return [{
    rule: 'missing-await',
    severity: 'critical',
    message: `Missing await on async call ".${methodName}()" — the promise will not be resolved before the test continues`,
    line: node.loc?.start.line ?? 0
  }]
}

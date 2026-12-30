import { simpleTraverse } from '@typescript-eslint/typescript-estree'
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

function looksLikePlaywright(receiver: TSESTree.Node, playwrightVars?: ReadonlySet<string>): boolean {
  const { root, names, optional, hasPlaywrightFilter } = chainOf(receiver)
  if (optional) return false // locators are never null: `el?.click()` is a DOM element
  if (hasPlaywrightFilter) return true
  if (root === 'this') return names.some(n => LOCATOR_FACTORY.test(n) || PLAYWRIGHT_ROOT.test(n))
  if (names.some(n => LOCATOR_FACTORY.test(n))) return true
  return root !== null && (PLAYWRIGHT_ROOT.test(root) || Boolean(playwrightVars?.has(root)))
}

function isPlaywrightFactoryExpr(raw: TSESTree.Node, knownVars: ReadonlySet<string>): boolean {
  const u = unwrapTs(raw)
  if (u.type !== 'CallExpression') return false
  const { root, names, optional } = chainOf(u)
  if (optional) return false
  if (names.some(n => PLAYWRIGHT_FACTORY.test(n))) return true
  if (
    root !== null &&
    (PLAYWRIGHT_ROOT.test(root) || knownVars.has(root)) &&
    names.some(n => PLAYWRIGHT_CHAIN.test(n))
  ) {
    return true
  }
  return false
}

/** Collect variable names initialized exclusively from Playwright factories (`newPage()`, `locator()`, `getBy*()`, `frameLocator()`). */
export function collectPlaywrightVars(root: TSESTree.Node): Set<string> {
  const pwVars = new Set<string>()
  const nonPwVars = new Set<string>()
  const entries: Array<{ name: string; init: TSESTree.Node }> = []

  simpleTraverse(root, {
    enter(node) {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        entries.push({ name: node.id.name, init: node.init })
      } else if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left.type === 'Identifier') {
        entries.push({ name: node.left.name, init: node.right })
      }
    }
  })

  for (let pass = 0; pass < 3; pass++) {
    let added = false
    for (const e of entries) {
      if (!pwVars.has(e.name) && isPlaywrightFactoryExpr(e.init, pwVars)) {
        pwVars.add(e.name)
        added = true
      }
    }
    if (!added) break
  }

  for (const e of entries) {
    if (!isPlaywrightFactoryExpr(e.init, pwVars)) nonPwVars.add(e.name)
  }
  for (const name of nonPwVars) pwVars.delete(name)
  return pwVars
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
  playwrightVars?: ReadonlySet<string>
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

  if (isExpectCall(node.callee.object)) return []

  // Only a call whose result is thrown away is a missing await. A promise that is assigned (`const p = page.waitForResponse(..)`),
  // put in `Promise.all([...])`, passed on, returned or chained is consumed somewhere else.
  if (parent?.type !== 'ExpressionStatement') return []
  if (DOM_AMBIGUOUS.has(methodName) && !looksLikePlaywright(node.callee.object, playwrightVars)) return []

  return [{
    rule: 'missing-await',
    severity: 'critical',
    message: `Missing await on async call ".${methodName}()" — the promise will not be resolved before the test continues`,
    line: node.loc?.start.line ?? 0
  }]
}

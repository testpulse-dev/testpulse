import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'

export const TEST_NAMES = new Set(['test', 'it', 'specify'])
export const SKIPPED_TEST_NAMES = new Set(['xtest', 'xit', 'xspecify'])
export const ACTIVE_TEST_MODIFIERS = new Set(['only', 'slow', 'fail', 'concurrent'])
export const SKIP_TEST_MODIFIERS = new Set(['skip', 'fixme', 'todo'])
const ACTIVE_DESCRIBE_MODIFIERS = new Set(['only', 'serial', 'parallel', 'concurrent', 'sequential'])
const SKIP_AST_KEYS = new Set(['parent', 'loc', 'range', 'tokens', 'comments'])

export interface TestCallOptions {
  /** Include Cypress/Mocha `specify(...)` alias (defaults to true). Pass false for Playwright/Vitest. */
  includeSpecify?: boolean
}

export function unwrapTs(node: TSESTree.Node): TSESTree.Node {
  let cur = node
  for (let i = 0; i < 30; i++) {
    if (cur.type === 'ChainExpression') { cur = cur.expression; continue }
    if (
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'TSNonNullExpression' ||
      cur.type === 'TSSatisfiesExpression'
    ) {
      cur = cur.expression
      continue
    }
    if (cur.type === 'AwaitExpression') { cur = cur.argument; continue }
    break
  }
  return cur
}

export function numericArrayLiteral(node: TSESTree.Node | undefined): number[] | null {
  if (!node) return null
  const u = unwrapTs(node)
  if (u.type !== 'ArrayExpression' || u.elements.length === 0) return null
  const nums: number[] = []
  for (const el of u.elements) {
    if (!el) return null
    const item = unwrapTs(el as TSESTree.Node)
    if (item.type !== 'Literal' || typeof item.value !== 'number') return null
    nums.push(item.value)
  }
  return nums
}

export function getPropertyNode(obj: TSESTree.ObjectExpression, keyName: string): TSESTree.Node | null {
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

export function getStringProp(obj: TSESTree.ObjectExpression, keyName: string): string | null {
  const val = getPropertyNode(obj, keyName)
  if (!val) return null
  const u = unwrapTs(val)
  return u.type === 'Literal' && typeof u.value === 'string' ? u.value : null
}

export function getBooleanProp(obj: TSESTree.ObjectExpression, keyName: string): boolean | null {
  const val = getPropertyNode(obj, keyName)
  if (!val) return null
  const u = unwrapTs(val)
  return u.type === 'Literal' && typeof u.value === 'boolean' ? u.value : null
}

export function urlFromArg(arg: TSESTree.Node | undefined): string | null {
  if (!arg) return null
  const u = unwrapTs(arg)
  if (u.type === 'Literal' && typeof u.value === 'string') return u.value
  if (u.type === 'TemplateLiteral') {
    // `${BASE_URL}/bookings/${id}`: a leading expression followed by a path is the base URL, not a path segment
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
    // BASE_URL + '/bookings': an identifier/member on the left followed by a path literal is a base URL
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

function readMemberChain(node: TSESTree.Node): string[] | null {
  const parts: string[] = []
  let cur: TSESTree.Node = node
  for (let i = 0; i < 10; i++) {
    if (cur.type === 'Identifier') {
      parts.push(cur.name)
      return parts.reverse()
    }
    if (cur.type === 'MemberExpression' && !cur.computed && cur.property.type === 'Identifier') {
      parts.push(cur.property.name)
      cur = cur.object
      continue
    }
    return null
  }
  return null
}

function extractTestCalleeParts(
  callee: TSESTree.Node,
  opts?: TestCallOptions
): { root: string; modifiers: string[]; skippedRoot: boolean } | null {
  let target = callee
  let hasEach = false
  if (target.type === 'CallExpression') {
    target = target.callee
    hasEach = true
  } else if (target.type === 'TaggedTemplateExpression') {
    target = target.tag
    hasEach = true
  }

  const chain = readMemberChain(target)
  if (!chain || chain.length === 0) return null

  const root = chain[0]
  const includeSpecify = opts?.includeSpecify ?? true
  const isActiveRoot = TEST_NAMES.has(root) && (includeSpecify || root !== 'specify')
  const isSkippedRoot = SKIPPED_TEST_NAMES.has(root) && (includeSpecify || root !== 'xspecify')
  if (!isActiveRoot && !isSkippedRoot) return null

  const mods = chain.slice(1)
  if (hasEach) {
    if (mods.length === 0 || mods[mods.length - 1] !== 'each') return null
    mods.pop()
  }
  for (const m of mods) {
    if (!ACTIVE_TEST_MODIFIERS.has(m) && !SKIP_TEST_MODIFIERS.has(m)) return null
  }
  return { root, modifiers: mods, skippedRoot: isSkippedRoot }
}

function extractDescribeCalleeParts(callee: TSESTree.Node): { skipped: boolean } | null {
  let target = callee
  let hasEach = false
  if (target.type === 'CallExpression') {
    target = target.callee
    hasEach = true
  } else if (target.type === 'TaggedTemplateExpression') {
    target = target.tag
    hasEach = true
  }

  const chain = readMemberChain(target)
  if (!chain || chain.length === 0) return null

  const first = chain[0]
  let skippedRoot = false
  let mods: string[]

  if (first === 'xdescribe' || first === 'xcontext') {
    skippedRoot = true
    mods = chain.slice(1)
  } else if (first === 'describe' || first === 'context') {
    mods = chain.slice(1)
  } else if ((first === 'test' || first === 'it') && chain[1] === 'describe') {
    mods = chain.slice(2)
  } else {
    return null
  }

  if (hasEach) {
    if (mods.length === 0 || mods[mods.length - 1] !== 'each') return null
    mods.pop()
  }

  for (const m of mods) {
    if (!ACTIVE_DESCRIBE_MODIFIERS.has(m) && !SKIP_TEST_MODIFIERS.has(m)) return null
  }

  const skipped = skippedRoot || mods.some(m => SKIP_TEST_MODIFIERS.has(m))
  return { skipped }
}

/** True for skipped describe/context suites (`xdescribe`, `describe.skip`, `describe.skip.each`, `test.describe.serial.skip`, etc.). */
export function isSkippedDescribeCall(node: TSESTree.Node): boolean {
  if (node.type !== 'CallExpression') return false
  const parts = extractDescribeCalleeParts(node.callee)
  return Boolean(parts?.skipped)
}

/** True for active describe/context blocks (`only`, `serial`, `parallel`, `concurrent`, `sequential`, `each`). */
export function isDescribeBlockCall(call: TSESTree.CallExpression): boolean {
  const parts = extractDescribeCalleeParts(call.callee)
  return Boolean(parts && !parts.skipped)
}

/** True for `.skip`, `.fixme`, `.todo`, `xit`, `xtest`, or `xspecify` test declarations (including `.skip.each(...)`). */
export function isSkippedTestCall(node: TSESTree.Node, opts?: TestCallOptions): boolean {
  if (node.type !== 'CallExpression') return false
  const parts = extractTestCalleeParts(node.callee, opts)
  return Boolean(parts && (parts.skippedRoot || parts.modifiers.some(m => SKIP_TEST_MODIFIERS.has(m))))
}

/** True for active test declarations (`test`/`it`/`specify`, `.only`/`.slow`/`.fail`/`.concurrent`, `.each(...)`). */
export function isTestCall(node: TSESTree.Node, opts?: TestCallOptions): boolean {
  if (node.type !== 'CallExpression') return false
  const parts = extractTestCalleeParts(node.callee, opts)
  return Boolean(parts && !parts.skippedRoot && parts.modifiers.every(m => ACTIVE_TEST_MODIFIERS.has(m)))
}

function isAstNode(val: unknown): val is TSESTree.Node {
  return typeof val === 'object' && val !== null && typeof (val as { type?: unknown }).type === 'string'
}

/**
 * Traverse an AST recursively while pruning entire subtrees of any skipped describe suite
 * (`xdescribe`, `describe.skip`, `test.describe.fixme`, etc.) and skipped tests, invoking `visitor` on active tests.
 */
export function walkActiveTests(
  ast: TSESTree.Node,
  opts: TestCallOptions,
  visitor: (call: TSESTree.CallExpression) => void
): void {
  const visit = (node: TSESTree.Node): void => {
    if (isSkippedDescribeCall(node)) return
    if (isSkippedTestCall(node, opts)) return
    if (isTestCall(node, opts)) {
      visitor(node as TSESTree.CallExpression)
      return
    }
    const record = node as unknown as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (SKIP_AST_KEYS.has(key)) continue
      const child = record[key]
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) visit(item)
        }
      } else if (isAstNode(child)) {
        visit(child)
      }
    }
  }
  visit(ast)
}

/** Count active titled test declarations in an AST, pruning skipped describe suites and skipped tests. */
export function countTestsInAst(ast: TSESTree.Node, opts: TestCallOptions = {}): number {
  let count = 0
  walkActiveTests(ast, opts, call => {
    if (getTestTitle(call.arguments[0] as TSESTree.Node | undefined) !== null) count++
  })
  return count
}

/** Extract test title from a string literal or static/interpolated template literal. */
export function getTestTitle(arg: TSESTree.Node | undefined): string | null {
  if (!arg) return null
  if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value
  if (arg.type === 'TemplateLiteral') {
    let out = ''
    arg.quasis.forEach((q, i) => {
      out += q.value.cooked ?? ''
      if (i < arg.expressions.length) out += '${…}'
    })
    return out
  }
  return null
}

const NON_ASSERTING_EXPECT_METHODS = new Set(['soft', 'poll', 'extend', 'configure'])

/** True when `node` is an `expect` call with a chained matcher (excludes bare `expect(x)`, `expect.soft(x)`, `expect.poll(fn)`). */
export function isExpectAssertionCall(node: TSESTree.Node): boolean {
  if (node.type !== 'CallExpression') return false
  if (rootIdentifierName(node) !== 'expect') return false
  if (node.callee.type === 'Identifier' && node.callee.name === 'expect') return false
  if (
    node.callee.type === 'MemberExpression' &&
    node.callee.object.type === 'Identifier' &&
    node.callee.object.name === 'expect' &&
    node.callee.property.type === 'Identifier' &&
    NON_ASSERTING_EXPECT_METHODS.has(node.callee.property.name)
  ) {
    return false
  }
  return true
}

const CHAI_PROPERTY_ASSERTIONS = new Set([
  'true', 'false', 'ok', 'null', 'undefined', 'NaN',
  'exist', 'empty', 'finite', 'arguments', 'extensible', 'sealed', 'frozen'
])

/** Match terminal Chai property assertions (`expect(x).to.be.true`, `expect(user).to.exist`, `expect(items).to.be.empty`). */
export function unwrapExpectPropertyAssertion(
  node: TSESTree.Node
): { subject: TSESTree.Node; negated: boolean; property: string } | null {
  if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return null
  const property = node.property.name
  if (!CHAI_PROPERTY_ASSERTIONS.has(property)) return null
  const chain = unwrapExpectChain(node.object)
  if (!chain) return null
  return { ...chain, property }
}

/** Walk up `.not` / `.resolves` / `.rejects` / Chai property chains from `expect(x)`, `expect.soft(x)`, or `expect.poll(fn)`. */
export function unwrapExpectChain(node: TSESTree.Node): { subject: TSESTree.Node; negated: boolean } | null {
  let cur: TSESTree.Node = node
  let negated = false
  for (let i = 0; i < 20; i++) {
    if (cur.type === 'CallExpression' && cur.callee.type === 'Identifier' && cur.callee.name === 'expect') {
      const subject = cur.arguments[0] as TSESTree.Node | undefined
      return subject ? { subject, negated } : null
    }
    if (
      cur.type === 'CallExpression' &&
      cur.callee.type === 'MemberExpression' &&
      cur.callee.object.type === 'Identifier' &&
      cur.callee.object.name === 'expect' &&
      cur.callee.property.type === 'Identifier' &&
      (cur.callee.property.name === 'soft' || cur.callee.property.name === 'poll')
    ) {
      const subject = cur.arguments[0] as TSESTree.Node | undefined
      return subject ? { subject, negated } : null
    }
    if (cur.type === 'MemberExpression') {
      if (cur.property.type === 'Identifier' && cur.property.name === 'not') negated = !negated
      cur = cur.object as TSESTree.Node
      continue
    }
    // Do NOT step across arbitrary intermediate CallExpressions (e.g. Chai `.property('self')`), which change the subject.
    return null
  }
  return null
}

export function buildParentMap(root: TSESTree.Node): WeakMap<TSESTree.Node, TSESTree.Node> {
  const parents = new WeakMap<TSESTree.Node, TSESTree.Node>()
  simpleTraverse(root, {
    enter(node, parent) {
      if (parent) parents.set(node, parent)
    }
  })
  return parents
}

export function sliceRange(source: string, node: TSESTree.Node | undefined): string {
  return node?.range ? source.slice(node.range[0], node.range[1]) : ''
}

export function containsNode(outer: TSESTree.Node, inner: TSESTree.Node): boolean {
  return Boolean(outer.range && inner.range && outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1])
}

/** Root identifier of a call/member chain: `expect.poll(...).toBe` -> `"expect"`. */
export function rootIdentifierName(node: TSESTree.Node): string | null {
  let cur: TSESTree.Node = node
  for (let i = 0; i < 30; i++) {
    if (cur.type === 'CallExpression') cur = cur.callee as TSESTree.Node
    else if (cur.type === 'MemberExpression') cur = cur.object as TSESTree.Node
    else if (cur.type === 'AwaitExpression') cur = cur.argument
    else if (
      cur.type === 'ChainExpression' ||
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'TSNonNullExpression' ||
      cur.type === 'TSSatisfiesExpression'
    ) {
      cur = cur.expression
    } else {
      break
    }
  }
  return cur.type === 'Identifier' ? cur.name : null
}

/** True when `node` references an identifier named `name` in value position (safe for `$res` / `res$`). */
export function referencesIdentifier(node: TSESTree.Node | undefined, name: string): boolean {
  if (!node) return false
  let found = false
  simpleTraverse(node, {
    enter(n, parent) {
      if (found || n.type !== 'Identifier' || n.name !== name) return
      if (parent) {
        if (parent.type === 'MemberExpression' && !parent.computed && parent.property === n) return
        if (parent.type === 'Property' && !parent.computed && !parent.shorthand && parent.key === n) return
        if ((parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && !parent.computed && parent.key === n) return
      }
      found = true
    }
  })
  return found
}

export interface BoundCallVar {
  varName: string
  declScope: TSESTree.Node
  callRange: [number, number]
}

export interface BoundStatusVar extends BoundCallVar {
  kind: 'status' | 'ok'
}

export interface VarScopeTracker {
  /** Resolve a call's bound variable and declaring scope (handles VariableDeclarator and AssignmentExpression). */
  resolveBoundVar(callNode: TSESTree.Node, altCallNode?: TSESTree.Node): BoundCallVar | null
  /**
   * Resolve destructured (`const { status: code } = await fetch(...)` / `const { status: code } = await res`)
   * and aliased (`const status = res.status` / `res.status()`) status/ok bindings tied to this HTTP call.
   */
  resolveStatusVars(
    callNode: TSESTree.Node,
    altCallNode?: TSESTree.Node,
    boundVar?: BoundCallVar | null
  ): BoundStatusVar[]
  /** True when `assertNode` runs after `bound.callRange`, within `bound.declScope`, before any overwrite, and unshadowed. */
  isAssertionInWindow(bound: BoundCallVar, assertNode: TSESTree.Node): boolean
}

function isBlockScopeNode(node: TSESTree.Node): boolean {
  return (
    node.type === 'BlockStatement' ||
    node.type === 'ForStatement' ||
    node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement' ||
    node.type === 'SwitchStatement' ||
    node.type === 'CatchClause' ||
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  )
}

function isFunctionScopeNode(node: TSESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  )
}

function collectPatternIds(
  pattern: TSESTree.Node | null | undefined,
  out: Array<{ name: string; range: [number, number] }>
): void {
  if (!pattern) return
  if (pattern.type === 'Identifier') {
    if (pattern.range) out.push({ name: pattern.name, range: pattern.range })
    return
  }
  if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'Property') collectPatternIds(prop.value, out)
      else if (prop.type === 'RestElement') collectPatternIds(prop.argument, out)
    }
    return
  }
  if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) collectPatternIds(el, out)
    return
  }
  if (pattern.type === 'AssignmentPattern') {
    collectPatternIds(pattern.left, out)
    return
  }
  if (pattern.type === 'RestElement') {
    collectPatternIds(pattern.argument, out)
  }
}

interface VarWriteEntry {
  range: [number, number]
  kind: 'decl' | 'assign'
  rawScope: TSESTree.Node
  targetScope: TSESTree.Node
}

interface DestructuredStatusEntry {
  init: TSESTree.Node
  varName: string
  kind: 'status' | 'ok'
  writeKind: 'decl' | 'assign'
  rawScope: TSESTree.Node
  initRange: [number, number]
}

interface MemberStatusEntry {
  receiver: TSESTree.Node
  varName: string
  kind: 'status' | 'ok'
  writeKind: 'decl' | 'assign'
  rawScope: TSESTree.Node
  initRange: [number, number]
}

function classifyStatusPropName(name: string): 'status' | 'ok' | null {
  if (name === 'status' || name === 'statusCode') return 'status'
  if (name === 'ok') return 'ok'
  return null
}

function extractObjectPatternPropName(key: TSESTree.Node, computed: boolean): string | null {
  if (computed) return null
  if (key.type === 'Identifier') return key.name
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value
  return null
}

function extractMemberPropName(node: TSESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value
  }
  return null
}

function extractStatusMemberAccess(rhs: TSESTree.Node): { receiver: TSESTree.Node; kind: 'status' | 'ok' } | null {
  const u = unwrapTs(rhs)
  let member: TSESTree.MemberExpression | null = null
  if (u.type === 'MemberExpression') {
    member = u
  } else if (u.type === 'CallExpression' && u.arguments.length === 0) {
    const callee = unwrapTs(u.callee)
    if (callee.type === 'MemberExpression') member = callee
  }
  if (!member) return null
  const propName = extractMemberPropName(member)
  if (!propName) return null
  const kind = classifyStatusPropName(propName)
  if (!kind) return null
  return { receiver: unwrapTs(member.object), kind }
}

/**
 * Track variable declarations, destructuring bindings, reassignments, and lexical scopes inside a test body
 * so reused names (`let res`, separate `test.step` blocks, shadowing) never steal assertions across calls.
 */
export function createVarScopeTracker(root: TSESTree.Node): VarScopeTracker {
  const parents = buildParentMap(root)

  const nearestScope = (node: TSESTree.Node, fnOnly: boolean): TSESTree.Node => {
    let cur: TSESTree.Node | undefined = node
    while (cur && cur !== root) {
      if (fnOnly ? isFunctionScopeNode(cur) : isBlockScopeNode(cur)) return cur
      cur = parents.get(cur)
    }
    return root
  }

  const parentScope = (scope: TSESTree.Node): TSESTree.Node | null => {
    if (scope === root) return null
    const p = parents.get(scope)
    return p ? nearestScope(p, false) : root
  }

  const declsByScope = new Map<TSESTree.Node, Set<string>>()
  const declScopesByName = new Map<string, Set<TSESTree.Node>>()
  const writesByName = new Map<string, VarWriteEntry[]>()
  const callInitBindings = new Map<TSESTree.Node, { varName: string; kind: 'decl' | 'assign'; rawScope: TSESTree.Node }>()
  const destructuredStatusEntries: DestructuredStatusEntry[] = []
  const memberStatusEntries: MemberStatusEntry[] = []

  const recordStatusDestructure = (
    pattern: TSESTree.ObjectPattern,
    initNode: TSESTree.Node,
    writeKind: 'decl' | 'assign',
    rawScope: TSESTree.Node
  ) => {
    const init = unwrapTs(initNode)
    const initRange = initNode.range ?? init.range
    if (!initRange) return
    for (const prop of pattern.properties) {
      if (prop.type !== 'Property') continue
      const keyName = extractObjectPatternPropName(prop.key, prop.computed)
      if (!keyName) continue
      const kind = classifyStatusPropName(keyName)
      if (!kind) continue
      let targetName: string | null = null
      if (prop.value.type === 'Identifier') targetName = prop.value.name
      else if (prop.value.type === 'AssignmentPattern' && prop.value.left.type === 'Identifier') {
        targetName = prop.value.left.name
      }
      if (targetName) {
        destructuredStatusEntries.push({ init, varName: targetName, kind, writeKind, rawScope, initRange })
      }
    }
  }

  const recordStatusMemberAlias = (
    varName: string,
    initNode: TSESTree.Node,
    writeKind: 'decl' | 'assign',
    rawScope: TSESTree.Node
  ) => {
    const access = extractStatusMemberAccess(initNode)
    const initRange = initNode.range
    if (!access || !initRange) return
    memberStatusEntries.push({
      receiver: access.receiver,
      varName,
      kind: access.kind,
      writeKind,
      rawScope,
      initRange,
    })
  }

  const recordDecl = (name: string, scope: TSESTree.Node, range?: [number, number]) => {
    let names = declsByScope.get(scope)
    if (!names) { names = new Set(); declsByScope.set(scope, names) }
    names.add(name)

    let scopes = declScopesByName.get(name)
    if (!scopes) { scopes = new Set(); declScopesByName.set(name, scopes) }
    scopes.add(scope)

    if (range) {
      let writes = writesByName.get(name)
      if (!writes) { writes = []; writesByName.set(name, writes) }
      writes.push({ range, kind: 'decl', rawScope: scope, targetScope: scope })
    }
  }

  const recordAssign = (name: string, rawScope: TSESTree.Node, range: [number, number]) => {
    let writes = writesByName.get(name)
    if (!writes) { writes = []; writesByName.set(name, writes) }
    writes.push({ range, kind: 'assign', rawScope, targetScope: root })
  }

  simpleTraverse(root, {
    enter(node) {
      if (node.type === 'VariableDeclaration') {
        const scope = nearestScope(node, node.kind === 'var')
        for (const decl of node.declarations) {
          const ids: Array<{ name: string; range: [number, number] }> = []
          collectPatternIds(decl.id, ids)
          for (const id of ids) recordDecl(id.name, scope, id.range)
          if (decl.id.type === 'Identifier' && decl.init) {
            callInitBindings.set(unwrapTs(decl.init), { varName: decl.id.name, kind: 'decl', rawScope: scope })
            recordStatusMemberAlias(decl.id.name, decl.init, 'decl', scope)
          } else if (decl.id.type === 'ObjectPattern' && decl.init) {
            recordStatusDestructure(decl.id, decl.init, 'decl', scope)
          }
        }
        return
      }
      if (node.type === 'AssignmentExpression') {
        const rawScope = nearestScope(node, false)
        const ids: Array<{ name: string; range: [number, number] }> = []
        collectPatternIds(node.left, ids)
        for (const id of ids) recordAssign(id.name, rawScope, id.range)
        if (node.operator === '=' && node.left.type === 'Identifier') {
          callInitBindings.set(unwrapTs(node.right), { varName: node.left.name, kind: 'assign', rawScope })
          recordStatusMemberAlias(node.left.name, node.right, 'assign', rawScope)
        } else if (node.operator === '=' && node.left.type === 'ObjectPattern') {
          recordStatusDestructure(node.left, node.right, 'assign', rawScope)
        }
        return
      }
      if (node.type === 'CatchClause' && node.param) {
        const ids: Array<{ name: string; range: [number, number] }> = []
        collectPatternIds(node.param, ids)
        for (const id of ids) recordDecl(id.name, node)
        return
      }
      if (node !== root && isFunctionScopeNode(node)) {
        const fn = node as TSESTree.FunctionDeclaration | TSESTree.FunctionExpression | TSESTree.ArrowFunctionExpression
        const ids: Array<{ name: string; range: [number, number] }> = []
        for (const param of fn.params) {
          collectPatternIds(param.type === 'TSParameterProperty' ? param.parameter : param, ids)
        }
        for (const id of ids) recordDecl(id.name, node)
      }
    }
  })

  const resolveDeclScope = (name: string, startScope: TSESTree.Node): TSESTree.Node => {
    let cur: TSESTree.Node | null = startScope
    while (cur) {
      if (declsByScope.get(cur)?.has(name)) return cur
      cur = parentScope(cur)
    }
    return root
  }

  for (const [name, writes] of writesByName) {
    for (const w of writes) {
      if (w.kind === 'assign') w.targetScope = resolveDeclScope(name, w.rawScope)
    }
  }

  const isAssertionInWindow = (bound: BoundCallVar, assertNode: TSESTree.Node): boolean => {
    if (!assertNode.range) return false
    if (assertNode.range[0] < bound.callRange[1]) return false
    if (!containsNode(bound.declScope, assertNode)) return false

    const declScopes = declScopesByName.get(bound.varName)
    if (declScopes) {
      for (const s of declScopes) {
        if (s !== bound.declScope && containsNode(bound.declScope, s) && containsNode(s, assertNode)) {
          return false
        }
      }
    }

    const writes = writesByName.get(bound.varName)
    if (writes) {
      for (const w of writes) {
        if (
          w.targetScope === bound.declScope &&
          w.range[0] >= bound.callRange[1] &&
          w.range[0] <= assertNode.range[0]
        ) {
          return false
        }
      }
    }
    return true
  }

  const resolveBoundVar = (callNode: TSESTree.Node, altCallNode?: TSESTree.Node): BoundCallVar | null => {
    const entry = callInitBindings.get(callNode) ?? (altCallNode ? callInitBindings.get(altCallNode) : undefined)
    if (!entry || !callNode.range) return null
    const declScope = entry.kind === 'decl' ? entry.rawScope : resolveDeclScope(entry.varName, entry.rawScope)
    return { varName: entry.varName, declScope, callRange: callNode.range }
  }

  return {
    resolveBoundVar,
    resolveStatusVars(callNode, altCallNode, boundVar) {
      const resolvedBound = boundVar !== undefined ? boundVar : resolveBoundVar(callNode, altCallNode)
      const out: BoundStatusVar[] = []
      const matchesTarget = (node: TSESTree.Node): boolean =>
        node === callNode || (altCallNode !== undefined && node === altCallNode)

      for (const entry of destructuredStatusEntries) {
        const direct = matchesTarget(entry.init)
        const indirect =
          !direct &&
          resolvedBound !== null &&
          entry.init.type === 'Identifier' &&
          entry.init.name === resolvedBound.varName &&
          isAssertionInWindow(resolvedBound, entry.init)
        if (!direct && !indirect) continue
        const declScope = entry.writeKind === 'decl' ? entry.rawScope : resolveDeclScope(entry.varName, entry.rawScope)
        out.push({ varName: entry.varName, declScope, callRange: entry.initRange, kind: entry.kind })
      }

      for (const entry of memberStatusEntries) {
        const direct = matchesTarget(entry.receiver)
        const indirect =
          !direct &&
          resolvedBound !== null &&
          entry.receiver.type === 'Identifier' &&
          entry.receiver.name === resolvedBound.varName &&
          isAssertionInWindow(resolvedBound, entry.receiver)
        if (!direct && !indirect) continue
        const declScope = entry.writeKind === 'decl' ? entry.rawScope : resolveDeclScope(entry.varName, entry.rawScope)
        out.push({ varName: entry.varName, declScope, callRange: entry.initRange, kind: entry.kind })
      }

      return out
    },
    isAssertionInWindow,
  }
}

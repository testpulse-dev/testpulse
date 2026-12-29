import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import {
  getTestTitle,
  isSkippedTestCall,
  isTestCall,
  rootIdentifierName,
  sliceRange,
  unwrapExpectChain,
  unwrapTs,
} from './ts-ast-utils.js'

export interface AssertInfo {
  matcher: string       // 'toBe', 'toMatchSnapshot', 'toBeDefined', …
  subjectExpr: string   // best-effort stringification of the expect() subject
  line: number
}

export interface HelperCallInfo {
  receiver: string | null
  method: string
}

export interface PlaywrightTestCase {
  name: string
  line: number
  rangeKey?: string
  asserts: AssertInfo[]
  hasErrorPattern: boolean  // toThrow, .rejects, 4xx, catch with body
  hasNegativeAssertion: boolean   // .not.*, toBeHidden, toBeDisabled, absent outcomes
  hasSuccessStatusAssertion: boolean // asserts a 2xx status / toBeOK
  hasErrorStatusAssertion: boolean   // asserts a 4xx/5xx status somewhere in the test
  vacuousLoops: number[]             // lines of loops asserting over a list never checked for emptiness
  hasHelperAssertion: boolean     // calls expectFoo()/assertFoo() page-object helpers
  helperCalls?: HelperCallInfo[]  // project helper / page-object calls for cross-file resolution
  receiverTypes?: Map<string, string> // test-local variable/param -> class name
}

// Only matchers that say "something exists" without saying what. toBeNull/toBeUndefined/toBeFalsy
// are legitimate value assertions for "absent" outcomes, so they are NOT weak.
export const EXISTENCE_MATCHERS = new Set(['toBeDefined', 'toBeTruthy'])

const NEGATIVE_MATCHERS = new Set(['toBeHidden', 'toBeDisabled', 'toBeEmpty', 'toBeNull', 'toBeUndefined', 'toBeFalsy', 'toHaveCount'])
const HELPER_ASSERTION = /^(expect|assert|verify|ensure)[A-Z_]/
/** Page-object matchers (`post.toBeVisible()`); only when the chain does not start at `expect(...)`, whose matchers are ordinary assertions. */
const PAGE_OBJECT_MATCHER = /^to(Be|Have|Contain|Equal|Match)([A-Z_]|$)/
const MODEL_BUILTIN_ROOTS = new Set([
  'page', 'request', 'context', 'browser', 'test', 'expect', 'assert',
  'console', 'Math', 'JSON', 'Date', 'Promise', 'Object', 'Array', 'String', 'Number',
  'Set', 'Map', 'RegExp', 'Error', 'URL', 'URLSearchParams', 'Buffer'
])
const MODEL_BUILTIN_METHODS = new Set([
  'status', 'statusCode', 'ok', 'json', 'text', 'headers', 'allHeaders', 'headerValue', 'body', 'url',
  'then', 'catch', 'finally', 'map', 'filter', 'forEach', 'reduce', 'find', 'findIndex', 'some', 'every',
  'includes', 'indexOf', 'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'join', 'split', 'trim',
  'toLowerCase', 'toUpperCase', 'replace', 'match', 'toString', 'valueOf', 'keys', 'values', 'entries',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'fetch', 'require'
])

function extractTypeName(typeNode: TSESTree.TypeNode | undefined): string | null {
  if (!typeNode) return null
  if (typeNode.type === 'TSTypeReference') {
    if (typeNode.typeName.type === 'Identifier') return typeNode.typeName.name
    if (typeNode.typeName.type === 'TSQualifiedName' && typeNode.typeName.right.type === 'Identifier') {
      return typeNode.typeName.right.name
    }
    return null
  }
  if (typeNode.type === 'TSUnionType') {
    const nonNullish = typeNode.types.filter(
      t => t.type !== 'TSNullKeyword' && t.type !== 'TSUndefinedKeyword' && t.type !== 'TSVoidKeyword'
    )
    if (nonNullish.length === 1) return extractTypeName(nonNullish[0])
  }
  return null
}

function extractExprType(expr: TSESTree.Node | null | undefined): string | null {
  if (!expr) return null
  if (expr.type === 'AwaitExpression') return extractExprType(expr.argument)
  if (expr.type === 'NewExpression' && expr.callee.type === 'Identifier') return expr.callee.name
  if (expr.type === 'TSAsExpression') return extractTypeName(expr.typeAnnotation)
  if (expr.type === 'TSTypeAssertion') return extractTypeName(expr.typeAnnotation)
  return null
}

function collectPatternTypes(
  pattern: TSESTree.Node,
  out: Map<string, string>,
  namedTypeLiterals: Map<string, TSESTree.TSTypeLiteral>
): void {
  if (pattern.type === 'Identifier') {
    const t = extractTypeName(pattern.typeAnnotation?.typeAnnotation)
    if (t) out.set(pattern.name, t)
    return
  }
  if (pattern.type === 'AssignmentPattern') {
    collectPatternTypes(pattern.left, out, namedTypeLiterals)
    return
  }
  if (pattern.type === 'ObjectPattern') {
    const ann = pattern.typeAnnotation?.typeAnnotation
    let lit: TSESTree.TSTypeLiteral | undefined
    if (ann?.type === 'TSTypeLiteral') {
      lit = ann
    } else if (ann?.type === 'TSTypeReference' && ann.typeName.type === 'Identifier') {
      lit = namedTypeLiterals.get(ann.typeName.name)
    }
    if (!lit) return
    const propTypes = new Map<string, string>()
    for (const member of lit.members) {
      if (member.type === 'TSPropertySignature' && member.key.type === 'Identifier') {
        const t = extractTypeName(member.typeAnnotation?.typeAnnotation)
        if (t) propTypes.set(member.key.name, t)
      }
    }
    for (const prop of pattern.properties) {
      if (prop.type === 'Property' && prop.key.type === 'Identifier') {
        const localName = prop.value.type === 'Identifier' ? prop.value.name : prop.key.name
        const t = propTypes.get(prop.key.name)
        if (t) out.set(localName, t)
      }
    }
  }
}

/** Extract best-effort variable/parameter -> class name bindings from an AST subtree. */
export function extractReceiverTypes(root: TSESTree.Node): Map<string, string> {
  const out = new Map<string, string>()
  const namedTypeLiterals = new Map<string, TSESTree.TSTypeLiteral>()

  simpleTraverse(root, {
    enter(node) {
      if (node.type === 'TSInterfaceDeclaration') {
        // Convert interface members into a synthetic TSTypeLiteral-like lookup via a small map below
        // by storing a dummy TSTypeLiteral view if needed.
        const members = node.body.body
        namedTypeLiterals.set(node.id.name, {
          type: 'TSTypeLiteral',
          members,
          loc: node.loc,
          range: node.range
        } as TSESTree.TSTypeLiteral)
      } else if (node.type === 'TSTypeAliasDeclaration' && node.typeAnnotation.type === 'TSTypeLiteral') {
        namedTypeLiterals.set(node.id.name, node.typeAnnotation)
      }
    }
  })

  simpleTraverse(root, {
    enter(node) {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
        const annType = extractTypeName(node.id.typeAnnotation?.typeAnnotation)
        const initType = extractExprType(node.init)
        const resolved = annType ?? initType
        if (resolved) out.set(node.id.name, resolved)
      } else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
        const t = extractExprType(node.right)
        if (t) out.set(node.left.name, t)
      } else if (node.type === 'PropertyDefinition' && node.key.type === 'Identifier') {
        const annType = extractTypeName(node.typeAnnotation?.typeAnnotation)
        const initType = extractExprType(node.value)
        const resolved = annType ?? initType
        if (resolved) out.set(node.key.name, resolved)
      } else if (node.type === 'TSParameterProperty') {
        collectPatternTypes(node.parameter, out, namedTypeLiterals)
      } else if (
        node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression'
      ) {
        for (const p of node.params) {
          if (p.type !== 'TSParameterProperty') collectPatternTypes(p, out, namedTypeLiterals)
        }
      }
    }
  })

  return out
}
export const SNAPSHOT_MATCHERS = new Set([
  'toMatchSnapshot', 'toMatchInlineSnapshot', 'toMatchImageSnapshot'
])

export const ERROR_MATCHERS = new Set([
  'toThrow', 'toThrowError',
  'toThrowErrorMatchingSnapshot', 'toThrowErrorMatchingInlineSnapshot',
  'rejects'
])

function bestEffortCode(node: TSESTree.Node): string {
  const u = unwrapTs(node)
  if (u.type === 'Literal') return String(u.value)
  if (u.type === 'Identifier') return u.name
  if (u.type === 'MemberExpression') {
    const obj = bestEffortCode(u.object as TSESTree.Node)
    const prop = u.property.type === 'Identifier' ? u.property.name : '?'
    return `${obj}.${prop}`
  }
  if (u.type === 'CallExpression') {
    return `${bestEffortCode(u.callee as TSESTree.Node)}(...)`
  }
  return '…'
}

export type TestCallbackNode = (TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression) & {
  body: TSESTree.BlockStatement | TSESTree.Expression
}

/**
 * Extract the test body callback from a Playwright/Jest `test(...)` or `it(...)` call,
 * supporting both the 2-arg `test(title, fn)` and Playwright 3-arg `test(title, details, fn)` overloads,
 * as well as concise arrow-function bodies `() => expr`.
 */
export function getTestCallback(call: TSESTree.CallExpression): TestCallbackNode | null {
  for (const idx of [1, 2]) {
    const arg = call.arguments[idx]
    if (arg && (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression')) {
      return arg as TestCallbackNode
    }
  }
  return null
}

/** Count active Playwright/Jest test declarations from an already-parsed AST. */
export function countPlaywrightTests(ast: TSESTree.Program): number {
  let count = 0
  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (!isTestCall(node, { includeSpecify: false })) return
      if (getTestTitle((node as TSESTree.CallExpression).arguments[0] as TSESTree.Node | undefined) !== null) count++
    }
  })
  return count
}

function isNonEmptyLiteralExpr(node: TSESTree.Node | null | undefined): boolean {
  if (!node) return false
  const u = unwrapTs(node)
  if (u.type === 'ArrayExpression') return u.elements.length > 0
  if (u.type === 'ObjectExpression') return u.properties.length > 0
  return false
}

function isDescribeBlockCall(call: TSESTree.CallExpression): boolean {
  if (isSkippedTestCall(call, { includeSpecify: true })) return false
  const names: string[] = []
  let cur: TSESTree.Node = call.callee
  for (let i = 0; i < 6; i++) {
    if (cur.type === 'Identifier') { names.push(cur.name); break }
    if (cur.type === 'MemberExpression' && !cur.computed && cur.property.type === 'Identifier') {
      names.push(cur.property.name)
      cur = cur.object
      continue
    }
    return false
  }
  names.reverse()
  if (names.length === 0) return false
  const [first, ...rest] = names
  if (first === 'describe' || first === 'context') {
    return rest.every(m => m === 'only' || m === 'serial' || m === 'parallel')
  }
  if ((first === 'test' || first === 'it') && rest[0] === 'describe') {
    return rest.slice(1).every(m => m === 'only' || m === 'serial' || m === 'parallel')
  }
  return false
}

function collectScopeLiteralBindings(node: TSESTree.Node, out: Map<string, boolean>): void {
  if (node.type === 'VariableDeclaration') {
    for (const d of node.declarations) {
      if (d.id.type === 'Identifier') {
        out.set(d.id.name, isNonEmptyLiteralExpr(d.init))
      }
    }
    return
  }
  if (node.type === 'Program' || node.type === 'BlockStatement') {
    for (const stmt of node.body) collectScopeLiteralBindings(stmt, out)
    return
  }
  if (node.type === 'ExportNamedDeclaration' && node.declaration) {
    collectScopeLiteralBindings(node.declaration, out)
    return
  }
  if (node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression') {
    const call = node.expression
    // Recurse only into active describe/context blocks — never into tests, skipped blocks, or hooks.
    if (isDescribeBlockCall(call)) {
      for (const arg of call.arguments) {
        if ((arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') && arg.body.type === 'BlockStatement') {
          collectScopeLiteralBindings(arg.body, out)
        }
      }
    }
  }
}

export interface ExtractTestCasesOptions {
  includeSpecify?: boolean
  includeChaiLoopAsserts?: boolean
}

export function extractTestCases(
  ast: TSESTree.Program,
  source: string,
  opts?: ExtractTestCasesOptions
): PlaywrightTestCase[] {
  const cases: PlaywrightTestCase[] = []
  const includeSpecify = opts?.includeSpecify ?? false
  const loopAssertRe = opts?.includeChaiLoopAsserts
    ? /\bexpect\s*\(|\.\s*should\s*\(|\bassert\s*[.(]/
    : /\bexpect\s*\(/
  const fileBindings = new Map<string, boolean>()
  collectScopeLiteralBindings(ast, fileBindings)

  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (!isTestCall(node, { includeSpecify })) return
      const call = node as TSESTree.CallExpression
      const testName = getTestTitle(call.arguments[0] as TSESTree.Node | undefined)
      if (testName === null) return

      const callback = getTestCallback(call)
      if (!callback) return

      const localBindings = new Map<string, boolean>(fileBindings)
      simpleTraverse(callback.body as TSESTree.Node, {
        enter(inner) {
          if (inner.type === 'VariableDeclarator' && inner.id.type === 'Identifier') {
            localBindings.set(inner.id.name, isNonEmptyLiteralExpr(inner.init))
          }
        }
      })

      const tc: PlaywrightTestCase = {
        name: testName,
        line: call.loc?.start.line ?? 0,
        ...(call.range ? { rangeKey: `${call.range[0]}:${call.range[1]}` } : {}),
        asserts: [],
        hasErrorPattern: false,
        hasNegativeAssertion: false,
        hasSuccessStatusAssertion: false,
        hasErrorStatusAssertion: false,
        vacuousLoops: [],
        hasHelperAssertion: false,
        helperCalls: [],
        receiverTypes: extractReceiverTypes(callback)
      }

      simpleTraverse(callback.body as TSESTree.Node, {
        enter(inner) {
          // .matcher(…) where the chain roots in expect()
          if (
            inner.type === 'CallExpression' &&
            inner.callee.type === 'MemberExpression' &&
            inner.callee.property.type === 'Identifier'
          ) {
            const matcher = inner.callee.property.name
            const expectInfo = unwrapExpectChain(inner.callee.object as TSESTree.Node)

            if (expectInfo !== null) {
              const { subject, negated } = expectInfo
              const firstArg = inner.arguments[0]
              const numArg = firstArg && firstArg.type === 'Literal' && typeof firstArg.value === 'number' ? firstArg.value : undefined
              const subjectCode = bestEffortCode(subject)
              if (negated || NEGATIVE_MATCHERS.has(matcher) && !(matcher === 'toHaveCount' && numArg !== 0)) tc.hasNegativeAssertion = true
              if (!negated && (matcher === 'toBeOK' || (/status/i.test(subjectCode) && numArg !== undefined && numArg >= 200 && numArg < 300 && ['toBe', 'toEqual', 'toStrictEqual'].includes(matcher)))) {
                tc.hasSuccessStatusAssertion = true
              }
              if (!negated && /status/i.test(subjectCode) && numArg !== undefined && numArg >= 400 && ['toBe', 'toEqual', 'toStrictEqual'].includes(matcher)) {
                tc.hasErrorStatusAssertion = true
              }
              tc.asserts.push({
                matcher,
                subjectExpr: subjectCode,
                line: inner.loc?.start.line ?? 0
              })
              if (ERROR_MATCHERS.has(matcher)) tc.hasErrorPattern = true
            }
          }

          // for (const x of list) { expect(...) } with no emptiness check on `list` passes on an empty list
          if (inner.type === 'ForOfStatement' && inner.right.range && inner.body.range) {
            const listText = sliceRange(source, inner.right).trim()
            const bodyText = sliceRange(source, inner.body)
            if (loopAssertRe.test(bodyText) && callback.range) {
              const whole = sliceRange(source, callback)
              const esc = listText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
              const checked = new RegExp(`${esc}\\s*\\)?\\.length|expect\\(\\s*${esc}\\s*\\)\\.(?:toHaveLength|not\\.toEqual|not\\.toHaveLength|toBeGreaterThan|to\\.have\\.length)`).test(whole)
              const rightNode = unwrapTs(inner.right)
              let nonEmptyLiteral = isNonEmptyLiteralExpr(rightNode)
              if (!nonEmptyLiteral && rightNode.type === 'Identifier') {
                nonEmptyLiteral = localBindings.get(rightNode.name) === true
              } else if (
                !nonEmptyLiteral &&
                rightNode.type === 'CallExpression' &&
                rightNode.callee.type === 'MemberExpression' &&
                rightNode.callee.object.type === 'Identifier' &&
                rightNode.callee.object.name === 'Object' &&
                rightNode.callee.property.type === 'Identifier' &&
                (rightNode.callee.property.name === 'entries' || rightNode.callee.property.name === 'keys' || rightNode.callee.property.name === 'values')
              ) {
                const target = rightNode.arguments[0] ? unwrapTs(rightNode.arguments[0] as TSESTree.Node) : undefined
                if (isNonEmptyLiteralExpr(target)) nonEmptyLiteral = true
                else if (target?.type === 'Identifier') nonEmptyLiteral = localBindings.get(target.name) === true
              }
              if (!checked && !nonEmptyLiteral) tc.vacuousLoops.push(inner.loc?.start.line ?? 0)
            }
          }

          // page-object style helpers that assert internally: expectFoo(), poPage.assertBar()
          if (inner.type === 'CallExpression') {
            const c = inner.callee
            const leaf = c.type === 'Identifier' ? c.name : c.type === 'MemberExpression' && c.property.type === 'Identifier' ? c.property.name : ''
            const root = rootIdentifierName(inner)
            if (HELPER_ASSERTION.test(leaf)) tc.hasHelperAssertion = true
            else if (PAGE_OBJECT_MATCHER.test(leaf) && root !== 'expect') tc.hasHelperAssertion = true

            if (leaf && root !== 'expect' && root !== 'assert' && !MODEL_BUILTIN_METHODS.has(leaf)) {
              if (c.type === 'Identifier') {
                if (!MODEL_BUILTIN_ROOTS.has(c.name)) {
                  tc.helperCalls!.push({ receiver: null, method: c.name })
                }
              } else if (c.type === 'MemberExpression' && c.property.type === 'Identifier') {
                if (c.object.type === 'Identifier') {
                  if (!MODEL_BUILTIN_ROOTS.has(c.object.name)) {
                    tc.helperCalls!.push({ receiver: c.object.name, method: leaf })
                  }
                } else if (c.object.type === 'NewExpression' && c.object.callee.type === 'Identifier') {
                  tc.helperCalls!.push({ receiver: c.object.callee.name, method: leaf })
                } else if (root && !MODEL_BUILTIN_ROOTS.has(root)) {
                  tc.helperCalls!.push({ receiver: null, method: leaf })
                }
              }
            }
          }

          // .rejects accessor
          if (
            inner.type === 'MemberExpression' &&
            inner.property.type === 'Identifier' &&
            inner.property.name === 'rejects'
          ) {
            tc.hasErrorPattern = true
          }
        }
      })

      // Scan the callback BODY only: the test name itself ("should reject …") must not satisfy the check
      if (callback.range) {
        const testSrc = sliceRange(source, callback)
        if (/\b(4[0-9]{2}|throw|toThrow|\.rejects|\.catch\s*\(|fail|error)\b/i.test(testSrc)) {
          tc.hasErrorPattern = true
        }
      }

      cases.push(tc)
    }
  })

  return cases
}

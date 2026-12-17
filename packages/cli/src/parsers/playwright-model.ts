import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'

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
function chainRootName(node: TSESTree.Node): string | null {
  let cur: TSESTree.Node = node
  for (;;) {
    if (cur.type === 'CallExpression') { cur = cur.callee; continue }
    if (cur.type === 'MemberExpression') { cur = cur.object; continue }
    if (cur.type === 'AwaitExpression') { cur = cur.argument; continue }
    break
  }
  return cur.type === 'Identifier' ? cur.name : null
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
  if (node.type === 'Literal') return String(node.value)
  if (node.type === 'Identifier') return node.name
  if (node.type === 'MemberExpression') {
    const obj = bestEffortCode(node.object as TSESTree.Node)
    const prop = node.property.type === 'Identifier' ? node.property.name : '?'
    return `${obj}.${prop}`
  }
  if (node.type === 'CallExpression') {
    return `${bestEffortCode(node.callee as TSESTree.Node)}(...)`
  }
  return '…'
}

/** Walk up a `.resolves./.rejects.` chain to find the original expect(). */
function findExpectArg(node: TSESTree.Node): TSESTree.Node | null {
  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'expect'
  ) {
    return (node.arguments[0] as TSESTree.Node) ?? null
  }
  if (node.type === 'MemberExpression') {
    return findExpectArg(node.object as TSESTree.Node)
  }
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
    return findExpectArg(node.callee.object as TSESTree.Node)
  }
  return null
}

export type TestCallbackNode = (TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression) & {
  body: TSESTree.BlockStatement
}

/**
 * Extract the test body callback from a Playwright/Jest `test(...)` or `it(...)` call,
 * supporting both the 2-arg `test(title, fn)` and Playwright 3-arg `test(title, details, fn)` overloads.
 */
export function getTestCallback(call: TSESTree.CallExpression): TestCallbackNode | null {
  for (const idx of [1, 2]) {
    const arg = call.arguments[idx]
    if (
      arg &&
      (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') &&
      arg.body.type === 'BlockStatement'
    ) {
      return arg as TestCallbackNode
    }
  }
  return null
}

const TEST_MODIFIERS = new Set(['only', 'skip', 'fixme', 'fail', 'slow'])

/** Count Playwright/Jest test declarations from an already-parsed AST. */
export function countPlaywrightTests(ast: TSESTree.Program): number {
  let count = 0
  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (node.type !== 'CallExpression') return
      const callee = node.callee
      let isTest = false
      if (callee.type === 'Identifier') {
        isTest = callee.name === 'test' || callee.name === 'it'
      } else if (
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        (callee.object.name === 'test' || callee.object.name === 'it') &&
        callee.property.type === 'Identifier' &&
        TEST_MODIFIERS.has(callee.property.name)
      ) {
        isTest = true
      }
      if (!isTest) return
      const first = node.arguments[0]
      if (!first) return
      const isTitle =
        (first.type === 'Literal' && typeof first.value === 'string') ||
        first.type === 'TemplateLiteral'
      if (isTitle) count++
    }
  })
  return count
}

export function extractTestCases(ast: TSESTree.Program, source: string): PlaywrightTestCase[] {
  const cases: PlaywrightTestCase[] = []

  simpleTraverse(ast as TSESTree.Node, {
    enter(node) {
      if (
        node.type !== 'CallExpression' ||
        node.callee.type !== 'Identifier' ||
        !['test', 'it'].includes(node.callee.name)
      ) return

      const nameArg = node.arguments[0]
      if (!nameArg || nameArg.type !== 'Literal' || typeof nameArg.value !== 'string') return

      const callback = getTestCallback(node)
      if (!callback) return

      const tc: PlaywrightTestCase = {
        name: nameArg.value,
        line: node.loc?.start.line ?? 0,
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
            const subject = findExpectArg(inner.callee.object as TSESTree.Node)

            if (subject !== null) {
              // negated chain: expect(x).not.toBeVisible()
              let chain: TSESTree.Node = inner.callee.object as TSESTree.Node
              let negated = false
              while (chain.type === 'MemberExpression') {
                if (chain.property.type === 'Identifier' && chain.property.name === 'not') negated = !negated
                chain = chain.object as TSESTree.Node
              }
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
                subjectExpr: bestEffortCode(subject),
                line: inner.loc?.start.line ?? 0
              })
              if (ERROR_MATCHERS.has(matcher)) tc.hasErrorPattern = true
            }
          }

          // for (const x of list) { expect(...) } with no emptiness check on `list` passes on an empty list
          if (inner.type === 'ForOfStatement' && inner.right.range && inner.body.range) {
            const listText = source.slice(inner.right.range[0], inner.right.range[1]).trim()
            const bodyText = source.slice(inner.body.range[0], inner.body.range[1])
            if (/\bexpect\s*\(/.test(bodyText) && callback.range) {
              const whole = source.slice(callback.range[0], callback.range[1])
              const esc = listText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
              const checked = new RegExp(`${esc}\\s*\\)?\\.length|expect\\(\\s*${esc}\\s*\\)\\.(toHaveLength|not\\.toEqual|not\\.toHaveLength|toBeGreaterThan)`).test(whole)
              const literalList = new RegExp(`(const|let|var)\\s+${esc}\\s*(:[^=]+)?=\\s*\\[`).test(whole) || /^\[/.test(listText) // a literal array is never empty
              // Object.entries(CONST) / CONST where CONST is a literal declared anywhere in the file is never empty
              const innerMatch = /^(?:Object\.(?:entries|keys|values)\()?([A-Za-z_$][\w$]*)\)?$/.exec(listText)
              const listId = innerMatch ? innerMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null
              const fileLiteral = listId !== null && new RegExp(`(const|let|var)\\s+${listId}\\s*(:[^=]+)?=\\s*[\\[{]`).test(source)
              if (!checked && !literalList && !fileLiteral) tc.vacuousLoops.push(inner.loc?.start.line ?? 0)
            }
          }

          // page-object style helpers that assert internally: expectFoo(), poPage.assertBar()
          if (inner.type === 'CallExpression') {
            const c = inner.callee
            const leaf = c.type === 'Identifier' ? c.name : c.type === 'MemberExpression' && c.property.type === 'Identifier' ? c.property.name : ''
            const root = chainRootName(inner)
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
        const testSrc = source.slice(callback.range[0], callback.range[1])
        if (/\b(4[0-9]{2}|throw|toThrow|\.rejects|\.catch\s*\(|fail|error)\b/i.test(testSrc)) {
          tc.hasErrorPattern = true
        }
      }

      cases.push(tc)
    }
  })

  return cases
}

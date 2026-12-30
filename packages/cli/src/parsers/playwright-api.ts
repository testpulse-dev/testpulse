import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { EndpointCoverage } from '../types.js'
import { classifyOutcome, normalizeHomogeneousStatusSet } from '../security/classify.js'
import { isJsxFile } from './jsx.js'
import { getTestCallback } from './playwright-model.js'
import {
  type BoundCallVar,
  containsNode,
  createVarScopeTracker,
  getStringProp,
  getTestTitle,
  isTestCall,
  numericArrayLiteral,
  referencesIdentifier,
  sliceRange,
  unwrapExpectChain,
  unwrapTs,
  urlFromArg,
} from './ts-ast-utils.js'

const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head'])
const REQUEST_NAMES = /^(request|api|apiContext|apiRequest|apiClient|client)$/i
const SET_CONTAIN_MATCHERS = new Set(['toContain', 'toContainEqual'])
const PAYLOAD_PROP_RE = /^(?:body|data|json|payload)$/i
const STATUS_PROP_RE = /^(?:status|statusCode)$/i

/** True when `value` is a valid integer HTTP status code in 100..599. */
export function isValidHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
}

function memberPropName(node: TSESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value
  }
  return null
}

/**
 * True when an AST expression targets a response payload rather than the HTTP response object itself
 * (e.g. `res.body`, `res.data?.user`, `await res.json()`, `res.payload`, or bare `body`/`data`/`payload`).
 */
export function isPayloadSubject(raw: TSESTree.Node | undefined): boolean {
  if (!raw) return false
  let obj: TSESTree.Node = unwrapTs(raw)
  for (let i = 0; i < 15; i++) {
    if (obj.type === 'Identifier') return PAYLOAD_PROP_RE.test(obj.name)
    if (obj.type === 'MemberExpression') {
      const p = memberPropName(obj)
      if (p && PAYLOAD_PROP_RE.test(p)) return true
      obj = unwrapTs(obj.object)
      continue
    }
    if (obj.type === 'CallExpression') {
      obj = unwrapTs(obj.callee)
      continue
    }
    break
  }
  return false
}

/**
 * True when an AST expression accesses a response payload field named `status` / `statusCode`
 * (e.g. `res.body.status`, `res.data?.status`, `res.body['status']`, `(await res.json()).status`, `body.status`),
 * walking only the receiver spine so call arguments like `request.post(url, { data: ... }).status()` are unaffected.
 */
export function isBodyStatusNode(raw: TSESTree.Node | undefined): boolean {
  if (!raw) return false
  let cur = unwrapTs(raw)
  if (cur.type === 'CallExpression' && cur.callee.type === 'MemberExpression') {
    cur = unwrapTs(cur.callee)
  }
  if (cur.type !== 'MemberExpression') return false
  const prop = memberPropName(cur)
  if (!prop || !STATUS_PROP_RE.test(prop)) return false

  return isPayloadSubject(cur.object)
}

function getMethodOption(arg: TSESTree.Node | undefined): string {
  const u = arg ? unwrapTs(arg) : undefined
  if (!u || u.type !== 'ObjectExpression') return 'GET'
  return (getStringProp(u, 'method') ?? 'GET').toUpperCase()
}

/** Receiver is `request`, `page.request`, `context.request`, or a variable named like an API client. */
function isRequestReceiver(node: TSESTree.Node): boolean {
  if (node.type === 'Identifier') return REQUEST_NAMES.test(node.name)
  if (node.type === 'MemberExpression' && node.property.type === 'Identifier') return node.property.name === 'request'
  return false
}

interface PendingCall {
  node: TSESTree.CallExpression
  verb: string
  url: string
  boundVar: BoundCallVar | null
  optionsText: string
  line: number
}

const STATUS_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual'])

/** Extract HTTP calls made through Playwright's APIRequestContext, classified by expected outcome. */
export function extractPlaywrightEndpoints(source: string, filePath: string, preParsedAst?: TSESTree.Program): EndpointCoverage[] {
  let ast: TSESTree.Program
  if (preParsedAst) {
    ast = preParsedAst
  } else {
    try {
      ast = parse(source, { loc: true, range: true, jsx: isJsxFile(filePath) })
    } catch {
      return []
    }
  }
  const out: EndpointCoverage[] = []

  simpleTraverse(ast, {
    enter(node) {
      if (!isTestCall(node, { includeSpecify: false })) return
      const callNode = node as TSESTree.CallExpression
      const testName = getTestTitle(callNode.arguments[0] as TSESTree.Node | undefined)
      const callback = getTestCallback(callNode)
      if (testName === null || !callback) return

      const body = callback.body
      const testSource = sliceRange(source, body)
      const calls: PendingCall[] = []
      const asserts: Array<{ node: TSESTree.CallExpression; subject: TSESTree.Node; matcher: string; args: TSESTree.Node[]; negated: boolean }> = []

      simpleTraverse(body as TSESTree.Node, {
        enter(inner) {
          if (inner.type === 'CallExpression' && inner.callee.type === 'MemberExpression' && inner.callee.property.type === 'Identifier') {
            const prop = inner.callee.property.name
            if ((HTTP_VERBS.has(prop) || prop === 'fetch') && isRequestReceiver(inner.callee.object as TSESTree.Node)) {
              const url = urlFromArg(inner.arguments[0] as TSESTree.Node | undefined)
              if (url !== null) {
                const verb = prop === 'fetch'
                  ? getMethodOption(inner.arguments[1] as TSESTree.Node | undefined)
                  : prop.toUpperCase()
                calls.push({
                  node: inner,
                  verb,
                  url,
                  boundVar: null,
                  optionsText: sliceRange(source, inner.arguments[1] as TSESTree.Node | undefined),
                  line: inner.loc?.start.line ?? 0
                })
              }
            }
            // expect(<subject>).matcher(args) incl. .not parity / .resolves / expect.soft chains
            const chain = unwrapExpectChain(inner.callee.object as TSESTree.Node)
            if (chain) {
              asserts.push({ node: inner, subject: chain.subject, matcher: prop, args: inner.arguments as TSESTree.Node[], negated: chain.negated })
            }
          }
        }
      })

      // Resolve `const res = await request.get(...)` and `res = await request.get(...)` with lexical scope windows.
      const tracker = createVarScopeTracker(body as TSESTree.Node)
      for (const call of calls) {
        call.boundVar = tracker.resolveBoundVar(call.node)
      }

      for (const call of calls) {
        let status: number | null = null
        const boundVar = call.boundVar
        for (const a of asserts) {
          if (a.negated) continue // `.not.toBe(401)` / `.not.toContain(...)` says what the status is NOT
          const subjectText = sliceRange(source, a.subject)
          const arg = a.args[0] ? unwrapTs(a.args[0]) : undefined
          const boundVarName = boundVar !== null && tracker.isAssertionInWindow(boundVar, a.node) ? boundVar.varName : null

          if (SET_CONTAIN_MATCHERS.has(a.matcher)) {
            const argText = sliceRange(source, arg)
            const argTied = Boolean(
              arg && (
                containsNode(arg, call.node) ||
                (boundVarName !== null && referencesIdentifier(arg, boundVarName))
              )
            )
            if (argTied && !isBodyStatusNode(arg) && /status/i.test(argText)) {
              const nums = numericArrayLiteral(a.subject)
              const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
              if (rep !== null) { status = rep; break }
            }
          }

          const tied =
            containsNode(a.subject, call.node) ||
            (boundVarName !== null && referencesIdentifier(a.subject, boundVarName))
          if (!tied) continue
          if (
            STATUS_MATCHERS.has(a.matcher) &&
            !isBodyStatusNode(a.subject) &&
            /status/i.test(subjectText) &&
            arg?.type === 'Literal' &&
            isValidHttpStatus(arg.value)
          ) {
            status = arg.value
            break
          }
          if (a.matcher === 'toBeOneOf' && !isBodyStatusNode(a.subject) && /status/i.test(subjectText)) {
            const nums = numericArrayLiteral(arg)
            const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
            if (rep !== null) { status = rep; break }
          }
          if (
            a.matcher === 'toBeOK' ||
            (/\.ok\s*\(\s*\)/.test(subjectText) &&
              (a.matcher === 'toBeTruthy' ||
                (STATUS_MATCHERS.has(a.matcher) && arg?.type === 'Literal' && arg.value === true)))
          ) {
            status = status ?? 200
          }
        }

        const kinds = classifyOutcome({ status, scenarioName: testName, contextText: `${call.optionsText}\n${testSource}` })
        out.push({
          verb: call.verb,
          path: call.url,
          file: filePath,
          line: call.line,
          scenarioName: testName,
          via: 'direct',
          kinds,
          status
        })
      }
    }
  })

  return out
}

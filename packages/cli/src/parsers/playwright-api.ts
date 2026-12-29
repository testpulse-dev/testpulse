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
        for (const a of asserts) {
          if (a.negated) continue // `.not.toBe(401)` / `.not.toContain(...)` says what the status is NOT
          const subjectText = sliceRange(source, a.subject)
          const arg = a.args[0]
          const inVarWindow = call.boundVar !== null && tracker.isAssertionInWindow(call.boundVar, a.node)

          if (SET_CONTAIN_MATCHERS.has(a.matcher)) {
            const argText = sliceRange(source, arg)
            const argTied = Boolean(
              arg && (
                containsNode(arg, call.node) ||
                (inVarWindow && referencesIdentifier(arg, call.boundVar!.varName))
              )
            )
            if (argTied && /status/i.test(argText)) {
              const nums = numericArrayLiteral(a.subject)
              const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
              if (rep !== null) { status = rep; break }
            }
          }

          const tied =
            containsNode(a.subject, call.node) ||
            (inVarWindow && referencesIdentifier(a.subject, call.boundVar!.varName))
          if (!tied) continue
          if (STATUS_MATCHERS.has(a.matcher) && /status/i.test(subjectText) && arg?.type === 'Literal' && typeof arg.value === 'number') {
            status = arg.value
            break
          }
          if (a.matcher === 'toBeOneOf' && /status/i.test(subjectText)) {
            const nums = numericArrayLiteral(arg)
            const rep = nums ? normalizeHomogeneousStatusSet(nums) : null
            if (rep !== null) { status = rep; break }
          }
          if (a.matcher === 'toBeOK' || (/\.ok\s*\(\s*\)/.test(subjectText) && a.matcher === 'toBeTruthy')) status = status ?? 200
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

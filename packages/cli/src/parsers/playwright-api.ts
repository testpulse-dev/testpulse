import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { EndpointCoverage } from '../types.js'
import { classifyOutcome } from '../security/classify.js'
import { isJsxFile } from './jsx.js'
import { getTestCallback } from './playwright-model.js'
import {
  type CollectedAssert,
  extractCallContext,
  isBodyStatusNode,
  isPayloadSubject,
  isValidHttpStatus,
  matchCallStatus,
} from './http-status-match.js'
import {
  type BoundCallVar,
  type BoundStatusVar,
  createVarScopeTracker,
  getStringProp,
  getTestTitle,
  sliceRange,
  unwrapExpectChain,
  unwrapTs,
  urlFromArg,
  walkActiveTests,
} from './ts-ast-utils.js'

export { isBodyStatusNode, isPayloadSubject, isValidHttpStatus }

const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head'])
const REQUEST_NAMES = /^(request|api|apiContext|apiRequest|apiClient|client)$/i

function getMethodOption(arg: TSESTree.Node | undefined): string {
  const u = arg ? unwrapTs(arg) : undefined
  if (u?.type !== 'ObjectExpression') return 'GET'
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
  statusVars: BoundStatusVar[]
  optionsText: string
  line: number
}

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

  walkActiveTests(ast, { includeSpecify: false }, callNode => {
    const testName = getTestTitle(callNode.arguments[0] as TSESTree.Node | undefined)
    const callback = getTestCallback(callNode)
    if (testName === null || !callback) return

    const body = callback.body
    const calls: PendingCall[] = []
    const asserts: CollectedAssert[] = []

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
                statusVars: [],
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

    // Resolve bound response vars & destructured/aliased status variables with lexical scope windows
    const tracker = createVarScopeTracker(body as TSESTree.Node)
    for (const call of calls) {
      call.boundVar = tracker.resolveBoundVar(call.node)
      call.statusVars = tracker.resolveStatusVars(call.node, undefined, call.boundVar)
    }

    for (const call of calls) {
      const status = matchCallStatus(call, asserts, tracker, source, {
        allowToBeOK: true,
        allowObjectMatchers: false,
        requireOkMethodCall: true,
      })
      const contextText = extractCallContext(call, body as TSESTree.Node, source, calls)
      const kinds = classifyOutcome({ status, scenarioName: testName, contextText })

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
  })

  return out
}

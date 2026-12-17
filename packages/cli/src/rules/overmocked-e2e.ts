import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { Issue } from '../types.js'
import { getTestCallback } from '../parsers/playwright-model.js'

const INTERACTION_METHODS = new Set([
  'click', 'dblclick', 'fill', 'type', 'press', 'pressSequentially',
  'check', 'uncheck', 'selectOption', 'setInputFiles', 'hover',
  'dragTo', 'submit', 'tap', 'focus', 'clear', 'dispatchEvent'
])

const REQUEST_INSPECT_METHODS = new Set([
  'request', 'postData', 'postDataJSON', 'headers', 'allHeaders', 'headerValue', 'method'
])

const WAIT_NETWORK_METHODS = new Set(['waitForRequest', 'waitForResponse'])

const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'fetch'])
const REQUEST_RECEIVERS = /^(request|api|apiContext|apiRequest|apiClient|client|axios|ky)$/i

const PLAYWRIGHT_BUILTIN_ROOTS = new Set([
  'page', 'context', 'browser', 'request', 'test', 'expect', 'assert',
  'console', 'Math', 'JSON', 'Date', 'Promise', 'Object', 'Array', 'String', 'Number',
  'Set', 'Map', 'RegExp', 'Error', 'URL', 'URLSearchParams', 'Buffer', 'Boolean'
])

function rootIdentifier(node: TSESTree.Node): string | null {
  let cur: TSESTree.Node = node
  for (let i = 0; i < 20; i++) {
    if (cur.type === 'CallExpression') cur = cur.callee as TSESTree.Node
    else if (cur.type === 'MemberExpression') cur = cur.object as TSESTree.Node
    else if (cur.type === 'AwaitExpression') cur = cur.argument
    else break
  }
  return cur.type === 'Identifier' ? cur.name : null
}

function isRouteRegistration(call: TSESTree.CallExpression): boolean {
  return (
    call.callee.type === 'MemberExpression' &&
    call.callee.object.type === 'Identifier' &&
    (call.callee.object.name === 'page' || call.callee.object.name === 'context') &&
    call.callee.property.type === 'Identifier' &&
    call.callee.property.name === 'route'
  )
}

function isStatic2xxFulfillArg(arg: TSESTree.Node | undefined): boolean {
  if (!arg) return true // route.fulfill() defaults to 200
  if (arg.type !== 'ObjectExpression') return false

  for (const prop of arg.properties) {
    if (prop.type !== 'Property') continue
    const keyName =
      prop.key.type === 'Identifier'
        ? prop.key.name
        : prop.key.type === 'Literal' && typeof prop.key.value === 'string'
          ? prop.key.value
          : null
    if (keyName === 'status') {
      if (prop.value.type !== 'Literal' || typeof prop.value.value !== 'number') return false
      return prop.value.value >= 200 && prop.value.value < 300
    }
  }
  return true
}

function isStatic2xxHandler(handler: TSESTree.Node | undefined): { ok: boolean; routeParam: string | null } {
  if (!handler || (handler.type !== 'ArrowFunctionExpression' && handler.type !== 'FunctionExpression')) {
    return { ok: false, routeParam: null }
  }
  const firstParam = handler.params[0]
  const routeParam = firstParam?.type === 'Identifier' ? firstParam.name : null
  if (!routeParam) return { ok: false, routeParam: null }

  let hasStaticFulfill = false
  let disqualified = false

  simpleTraverse(handler.body as TSESTree.Node, {
    enter(inner) {
      if (disqualified) return
      if (inner.type === 'IfStatement' || inner.type === 'ConditionalExpression' || inner.type === 'SwitchStatement') {
        disqualified = true
        return
      }
      if (
        inner.type === 'CallExpression' &&
        inner.callee.type === 'MemberExpression' &&
        inner.callee.object.type === 'Identifier' &&
        inner.callee.object.name === routeParam &&
        inner.callee.property.type === 'Identifier'
      ) {
        const method = inner.callee.property.name
        if (method === 'abort' || method === 'continue' || method === 'fallback' || method === 'fetch' || method === 'request') {
          disqualified = true
          return
        }
        if (method === 'fulfill') {
          if (isStatic2xxFulfillArg(inner.arguments[0] as TSESTree.Node | undefined)) {
            hasStaticFulfill = true
          } else {
            disqualified = true
          }
        }
      }
    }
  })

  return { ok: hasStaticFulfill && !disqualified, routeParam }
}

function isRealApiCall(call: TSESTree.CallExpression): boolean {
  if (call.callee.type === 'Identifier' && call.callee.name === 'fetch') return true
  if (call.callee.type !== 'MemberExpression' || call.callee.property.type !== 'Identifier') return false
  const prop = call.callee.property.name
  if (!HTTP_VERBS.has(prop)) return false
  const obj = call.callee.object
  if (obj.type === 'Identifier' && REQUEST_RECEIVERS.test(obj.name)) return true
  if (obj.type === 'MemberExpression' && obj.property.type === 'Identifier' && obj.property.name === 'request') return true
  return false
}

export function overmockedE2e(node: TSESTree.Node): Issue[] {
  if (
    node.type !== 'CallExpression' ||
    node.callee.type !== 'Identifier' ||
    !['test', 'it'].includes(node.callee.name)
  ) return []

  const callback = getTestCallback(node)
  if (!callback) return []

  const routeCalls: TSESTree.CallExpression[] = []
  simpleTraverse(callback.body as TSESTree.Node, {
    enter(inner) {
      if (inner.type === 'CallExpression' && isRouteRegistration(inner)) {
        routeCalls.push(inner)
      }
    }
  })

  if (routeCalls.length !== 1) return []

  const routeCall = routeCalls[0]
  const handlerCheck = isStatic2xxHandler(routeCall.arguments[1] as TSESTree.Node | undefined)
  if (!handlerCheck.ok) return []

  const pwDerivedVars = new Set<string>()
  if (handlerCheck.routeParam) pwDerivedVars.add(handlerCheck.routeParam)

  // Collect local variables initialized from Playwright built-ins (e.g. const heading = page.getByRole(...))
  simpleTraverse(callback.body as TSESTree.Node, {
    enter(inner) {
      if (inner.type === 'VariableDeclarator' && inner.id.type === 'Identifier' && inner.init) {
        const root = rootIdentifier(inner.init)
        if (root && PLAYWRIGHT_BUILTIN_ROOTS.has(root)) {
          pwDerivedVars.add(inner.id.name)
        }
      }
    }
  })

  let disqualified = false
  simpleTraverse(callback.body as TSESTree.Node, {
    enter(inner) {
      if (disqualified) return
      if (inner.type !== 'CallExpression') return

      if (isRealApiCall(inner)) {
        disqualified = true
        return
      }

      if (inner.callee.type === 'MemberExpression' && inner.callee.property.type === 'Identifier') {
        const method = inner.callee.property.name
        if (INTERACTION_METHODS.has(method) || REQUEST_INSPECT_METHODS.has(method) || WAIT_NETWORK_METHODS.has(method)) {
          disqualified = true
          return
        }
        if (
          method === 'url' &&
          !(inner.callee.object.type === 'Identifier' && inner.callee.object.name === 'page')
        ) {
          disqualified = true
          return
        }
      }

      const root = rootIdentifier(inner)
      if (root && !PLAYWRIGHT_BUILTIN_ROOTS.has(root) && !pwDerivedVars.has(root)) {
        disqualified = true
      }
    }
  })

  if (disqualified) return []

  const nameArg = node.arguments[0]
  const label = nameArg?.type === 'Literal' && typeof nameArg.value === 'string' ? ` "${nameArg.value}"` : ''
  return [{
    rule: 'overmocked-e2e',
    severity: 'warning',
    message: `Test${label} statically mocks its sole endpoint via route.fulfill() without verifying the outgoing request or exercising UI logic`,
    line: node.loc?.start.line ?? 0,
    category: 'ai-slop',
    suggestion: 'Verify the outgoing request payload/params (e.g. page.waitForRequest or route.request()), test error states, or exercise real UI interactions rather than only rendering a static 2xx mock'
  }]
}

import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { Issue } from '../types.js'

const STATUS_NAME = /^(?:http_?|response_?)?status(?:_?code)?$/i
const STATUS_PROP = /^(?:status|statusCode)$/i
const BOOLEAN_TRUE_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual'])

function unwrapAwait(node: TSESTree.Node): TSESTree.Node {
  return node.type === 'AwaitExpression' ? node.argument : node
}

function isStatusSubject(raw: TSESTree.Node | undefined): boolean {
  if (!raw) return false
  const node = unwrapAwait(raw)
  if (node.type === 'Identifier') return STATUS_NAME.test(node.name)
  if (node.type === 'MemberExpression' && node.property.type === 'Identifier') {
    return STATUS_PROP.test(node.property.name)
  }
  if (node.type === 'CallExpression' && node.arguments.length === 0) {
    if (node.callee.type === 'MemberExpression' && node.callee.property.type === 'Identifier') {
      return STATUS_PROP.test(node.callee.property.name)
    }
    if (node.callee.type === 'Identifier') {
      return /^get(?:Http)?Status(?:Code)?$/i.test(node.callee.name)
    }
  }
  return false
}

function numericLiteral(node: TSESTree.Node | undefined): number | null {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'number' && Number.isFinite(node.value)) {
    return node.value
  }
  return null
}

function extractStatusArray(node: TSESTree.Node | undefined): number[] | null {
  if (!node) return null
  let arr: TSESTree.ArrayExpression | null = null
  if (node.type === 'ArrayExpression') {
    arr = node
  } else if (
    node.type === 'NewExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'Set' &&
    node.arguments[0]?.type === 'ArrayExpression'
  ) {
    arr = node.arguments[0]
  }
  if (!arr) return null

  const nums: number[] = []
  for (const el of arr.elements) {
    if (!el) continue
    const n = numericLiteral(el)
    if (n === null) return null
    nums.push(n)
  }
  return nums
}

function hasMixedStatusCodes(codes: number[]): boolean {
  const has2xx = codes.some(c => c >= 200 && c < 300)
  const has4xxOr5xx = codes.some(c => c >= 400 && c < 600)
  return has2xx && has4xxOr5xx
}

/** Walk up .not / .resolves / .to.be / .to.not.be chain from expect(...). */
function expectChain(node: TSESTree.Node): { subject: TSESTree.Node; negated: boolean } | null {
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
      cur.callee.property.name === 'soft'
    ) {
      const subject = cur.arguments[0] as TSESTree.Node | undefined
      return subject ? { subject, negated } : null
    }
    if (cur.type === 'MemberExpression') {
      if (cur.property.type === 'Identifier' && cur.property.name === 'not') negated = !negated
      cur = cur.object as TSESTree.Node
      continue
    }
    if (cur.type === 'CallExpression' && cur.callee.type === 'MemberExpression') {
      cur = cur.callee.object as TSESTree.Node
      continue
    }
    return null
  }
  return null
}

function isItsStatusChain(node: TSESTree.Node): boolean {
  let cur: TSESTree.Node = node
  for (let i = 0; i < 12; i++) {
    if (
      cur.type === 'CallExpression' &&
      cur.callee.type === 'MemberExpression' &&
      cur.callee.property.type === 'Identifier' &&
      cur.callee.property.name === 'its'
    ) {
      const arg0 = cur.arguments[0]
      return arg0?.type === 'Literal' && (arg0.value === 'status' || arg0.value === 'statusCode')
    }
    if (cur.type === 'CallExpression' && cur.callee.type === 'MemberExpression') {
      cur = cur.callee.object as TSESTree.Node
      continue
    }
    if (cur.type === 'MemberExpression') {
      cur = cur.object as TSESTree.Node
      continue
    }
    break
  }
  return false
}

function checkBroadRangeExpr(expr: TSESTree.Node): string | null {
  if (expr.type !== 'BinaryExpression') return null
  const leftStatus = isStatusSubject(expr.left as TSESTree.Node)
  const rightStatus = isStatusSubject(expr.right as TSESTree.Node)
  if (!leftStatus && !rightStatus) return null

  if (leftStatus) {
    const n = numericLiteral(expr.right as TSESTree.Node)
    if (n === null) return null
    if (expr.operator === '<' && n > 400) return `status < ${n}`
    if (expr.operator === '<=' && n >= 400) return `status <= ${n}`
  }
  if (rightStatus) {
    const n = numericLiteral(expr.left as TSESTree.Node)
    if (n === null) return null
    if (expr.operator === '>' && n > 400) return `${n} > status`
    if (expr.operator === '>=' && n >= 400) return `${n} >= status`
  }
  return null
}

function checkIncludesExpr(expr: TSESTree.Node): number[] | null {
  if (
    expr.type !== 'CallExpression' ||
    expr.callee.type !== 'MemberExpression' ||
    expr.callee.property.type !== 'Identifier'
  ) return null
  const method = expr.callee.property.name
  if (method !== 'includes' && method !== 'has') return null
  if (!isStatusSubject(expr.arguments[0] as TSESTree.Node | undefined)) return null
  const codes = extractStatusArray(expr.callee.object as TSESTree.Node)
  if (!codes || !hasMixedStatusCodes(codes)) return null
  return codes
}

function collectDisjunctStatusCodes(expr: TSESTree.Node): number[] | null {
  const parts: TSESTree.Node[] = []
  const flatten = (n: TSESTree.Node) => {
    if (n.type === 'LogicalExpression' && n.operator === '||') {
      flatten(n.left as TSESTree.Node)
      flatten(n.right as TSESTree.Node)
    } else {
      parts.push(n)
    }
  }
  flatten(expr)
  if (parts.length < 2) return null

  const codes: number[] = []
  for (const part of parts) {
    if (part.type !== 'BinaryExpression' || (part.operator !== '===' && part.operator !== '==')) {
      return null
    }
    if (isStatusSubject(part.left as TSESTree.Node)) {
      const n = numericLiteral(part.right as TSESTree.Node)
      if (n === null) return null
      codes.push(n)
    } else if (isStatusSubject(part.right as TSESTree.Node)) {
      const n = numericLiteral(part.left as TSESTree.Node)
      if (n === null) return null
      codes.push(n)
    } else {
      return null
    }
  }
  return codes
}

function makeIssue(detail: string, line: number): Issue {
  return {
    rule: 'broad-status-assertion',
    severity: 'warning',
    message: `Overly broad HTTP status assertion (${detail}) passes on both success and failure responses`,
    line,
    category: 'ai-slop',
    suggestion: 'Assert the exact expected HTTP status code (or a same-class set such as [200, 201] for success or [400, 422] for client errors)'
  }
}

export function broadStatusAssertion(node: TSESTree.Node): Issue[] {
  const line = node.loc?.start.line ?? 0

  // Chai `.to.be.true` member expression
  if (
    node.type === 'MemberExpression' &&
    node.property.type === 'Identifier' &&
    node.property.name === 'true'
  ) {
    const chain = expectChain(node.object as TSESTree.Node)
    if (!chain || chain.negated) return []
    const rangeDetail = checkBroadRangeExpr(chain.subject)
    if (rangeDetail) return [makeIssue(rangeDetail, line)]
    const incCodes = checkIncludesExpr(chain.subject)
    if (incCodes) return [makeIssue(`[${incCodes.join(', ')}].includes(status)`, line)]
    const disjCodes = collectDisjunctStatusCodes(chain.subject)
    if (disjCodes && hasMixedStatusCodes(disjCodes)) {
      return [makeIssue(disjCodes.join(' || '), line)]
    }
    return []
  }

  if (
    node.type !== 'CallExpression' ||
    node.callee.type !== 'MemberExpression' ||
    node.callee.property.type !== 'Identifier'
  ) return []

  const matcher = node.callee.property.name
  const args = node.arguments as TSESTree.Node[]

  // Cypress: .its('status').should('be.lt' | 'be.below' | 'be.lessThan' | 'be.lte' | 'be.most' | 'be.oneOf', ...)
  if (matcher === 'should' && isItsStatusChain(node.callee.object as TSESTree.Node)) {
    const chainer = args[0]?.type === 'Literal' && typeof args[0].value === 'string' ? args[0].value : null
    if (!chainer || chainer.startsWith('not.')) return []
    if (chainer === 'be.lt' || chainer === 'be.below' || chainer === 'be.lessThan') {
      const n = numericLiteral(args[1])
      if (n !== null && n > 400) return [makeIssue(`status < ${n}`, line)]
    } else if (chainer === 'be.lte' || chainer === 'be.most') {
      const n = numericLiteral(args[1])
      if (n !== null && n >= 400) return [makeIssue(`status <= ${n}`, line)]
    } else if (chainer === 'be.oneOf') {
      const codes = extractStatusArray(args[1])
      if (codes && hasMixedStatusCodes(codes)) return [makeIssue(`oneOf [${codes.join(', ')}]`, line)]
    }
    return []
  }

  const chain = expectChain(node.callee.object as TSESTree.Node)
  if (!chain || chain.negated) return []
  const { subject } = chain

  // 1. Broad upper-bound range on status
  if (matcher === 'toBeLessThan' || matcher === 'below' || matcher === 'lessThan' || matcher === 'lt') {
    if (!isStatusSubject(subject)) return []
    const n = numericLiteral(args[0])
    if (n !== null && n > 400) return [makeIssue(`${matcher}(${n})`, line)]
    return []
  }
  if (matcher === 'toBeLessThanOrEqual' || matcher === 'lte' || matcher === 'most') {
    if (!isStatusSubject(subject)) return []
    const n = numericLiteral(args[0])
    if (n !== null && n >= 400) return [makeIssue(`${matcher}(${n})`, line)]
    return []
  }

  // 2. Array/set membership mixing 2xx and 4xx/5xx
  if (matcher === 'toContain' || matcher === 'toContainEqual' || matcher === 'include' || matcher === 'contain') {
    if (!isStatusSubject(args[0])) return []
    const codes = extractStatusArray(subject)
    if (codes && hasMixedStatusCodes(codes)) return [makeIssue(`[${codes.join(', ')}]`, line)]
    return []
  }

  if (matcher === 'toBeOneOf' || matcher === 'oneOf') {
    if (!isStatusSubject(subject)) return []
    const codes = extractStatusArray(args[0])
    if (codes && hasMixedStatusCodes(codes)) return [makeIssue(`${matcher}([${codes.join(', ')}])`, line)]
    return []
  }

  // 3. Boolean wrappers around includes(), range comparison, or || disjunctions
  const isTrueAssertion =
    matcher === 'toBeTruthy' ||
    (BOOLEAN_TRUE_MATCHERS.has(matcher) && args[0]?.type === 'Literal' && args[0].value === true)

  if (isTrueAssertion) {
    const rangeDetail = checkBroadRangeExpr(subject)
    if (rangeDetail) return [makeIssue(rangeDetail, line)]

    const incCodes = checkIncludesExpr(subject)
    if (incCodes) return [makeIssue(`[${incCodes.join(', ')}].includes(status)`, line)]

    const disjCodes = collectDisjunctStatusCodes(subject)
    if (disjCodes && hasMixedStatusCodes(disjCodes)) {
      return [makeIssue(disjCodes.join(' || '), line)]
    }
  }

  return []
}

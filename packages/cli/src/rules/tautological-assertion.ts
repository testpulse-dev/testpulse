import type { TSESTree } from '@typescript-eslint/typescript-estree'
import type { Issue } from '../types.js'
import { unwrapExpectChain } from '../parsers/ts-ast-utils.js'

function nodeCode(node: TSESTree.Node): string {
  if (node.type === 'Literal') return String(node.value)
  if (node.type === 'Identifier') return node.name
  if (node.type === 'TemplateLiteral') return '`…`'
  return '…'
}

/** Matchers where passing a specific literal subject is always trivially true. */
const SELF_PROVING: Record<string, (subject: TSESTree.Node) => boolean> = {
  toBeNull:      s => s.type === 'Literal' && s.value === null,
  toBeUndefined: s => s.type === 'Identifier' && s.name === 'undefined',
  toBeTruthy:    s => s.type === 'Literal' && Boolean(s.value) === true,
  toBeFalsy:     s => s.type === 'Literal' && !s.value,
  toBeDefined:   s => s.type === 'Literal' && s.value !== null,
  toBeNaN:       s => s.type === 'Identifier' && s.name === 'NaN',
}

/** Matchers where `.not.<matcher>()` with a specific literal subject is always trivially true. */
const NEGATED_SELF_PROVING: Record<string, (subject: TSESTree.Node) => boolean> = {
  toBeNull:      s => (s.type === 'Literal' && s.value !== null) || (s.type === 'Identifier' && s.name === 'undefined'),
  toBeUndefined: s => s.type === 'Literal',
  toBeTruthy:    s => (s.type === 'Literal' && !s.value) || (s.type === 'Identifier' && s.name === 'undefined'),
  toBeFalsy:     s => s.type === 'Literal' && Boolean(s.value) === true,
  toBeDefined:   s => s.type === 'Identifier' && s.name === 'undefined',
  toBeNaN:       s => s.type === 'Literal' && (typeof s.value !== 'number' || !Number.isNaN(s.value)),
}

function sameNode(a: TSESTree.Node, b: TSESTree.Node): boolean {
  if (a.type !== b.type) return false
  if (a.type === 'Literal' && b.type === 'Literal') return a.value === b.value
  if (a.type === 'Identifier' && b.type === 'Identifier') return a.name === b.name
  return false
}

const EQUALITY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toDeepEqual', 'eq', 'equal', 'eql'])

function isChaiBeOrToObject(node: TSESTree.Node): boolean {
  return (
    node.type === 'MemberExpression' &&
    node.property.type === 'Identifier' &&
    (node.property.name === 'be' || node.property.name === 'to')
  )
}

export function tautologicalAssertion(node: TSESTree.Node): Issue[] {
  // Chai/Cypress property assertions: expect(true).to.be.true, expect(false).to.be.false
  if (
    node.type === 'MemberExpression' &&
    node.property.type === 'Identifier' &&
    (node.property.name === 'true' || node.property.name === 'false') &&
    isChaiBeOrToObject(node.object)
  ) {
    const chain = unwrapExpectChain(node.object)
    if (!chain) return []
    const { subject, negated } = chain
    const expectedBool = node.property.name === 'true'
    const isTaut =
      subject.type === 'Literal' &&
      typeof subject.value === 'boolean' &&
      (negated ? subject.value !== expectedBool : subject.value === expectedBool)
    if (!isTaut) return []
    return [{
      rule: 'tautological-assertion',
      severity: 'critical',
      message: `Tautological assertion: expect(${nodeCode(subject)}).to.${negated ? 'not.' : ''}be.${node.property.name} can never fail`,
      line: node.loc?.start.line ?? 0,
      category: 'ai-slop',
      suggestion: 'Assert the actual computed value against the expected result, not a constant against itself'
    }]
  }

  if (
    node.type !== 'CallExpression' ||
    node.callee.type !== 'MemberExpression' ||
    node.callee.property.type !== 'Identifier'
  ) return []

  const matcherName = node.callee.property.name
  const chain = unwrapExpectChain(node.callee.object as TSESTree.Node)
  if (!chain) return []
  const { subject, negated } = chain

  let tautological = false
  const matcherArgs = node.arguments as TSESTree.Node[]

  if (!negated) {
    // expect(x).toBe(x), expect(x).toEqual(x), expect(x).to.eq(x), expect(x).to.deep.equal(x)
    if (EQUALITY_MATCHERS.has(matcherName)) {
      const arg = matcherArgs[0]
      if (arg && sameNode(subject, arg)) tautological = true
    }

    // expect(null).toBeNull(), expect(true).toBeTruthy(), …
    const selfProving = SELF_PROVING[matcherName]
    if (selfProving && selfProving(subject)) tautological = true
  } else {
    // expect(true).not.toBe(false), expect(1).not.toBe(2)
    if (EQUALITY_MATCHERS.has(matcherName)) {
      const arg = matcherArgs[0]
      if (arg && subject.type === 'Literal' && arg.type === 'Literal' && subject.value !== arg.value) {
        tautological = true
      }
    }

    // expect(1).not.toBeNull(), expect(false).not.toBeTruthy(), …
    const selfProving = NEGATED_SELF_PROVING[matcherName]
    if (selfProving && selfProving(subject)) tautological = true
  }

  if (!tautological) return []

  return [{
    rule: 'tautological-assertion',
    severity: 'critical',
    message: `Tautological assertion: expect(${nodeCode(subject)}).${negated ? 'not.' : ''}${matcherName}(…) can never fail`,
    line: node.loc?.start.line ?? 0,
    category: 'ai-slop',
    suggestion: 'Assert the actual computed value against the expected result, not a constant against itself'
  }]
}

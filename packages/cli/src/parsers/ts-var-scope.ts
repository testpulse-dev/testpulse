import { simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import {
  buildParentMap,
  containsNode,
  extractMemberPropName,
  unwrapTs,
} from './ts-ast-utils.js'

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

export function isBlockScopeNode(node: TSESTree.Node): boolean {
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

export function isFunctionScopeNode(node: TSESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  )
}

export function collectPatternIds(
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

export function createScopeNavigator(root: TSESTree.Node, parents: WeakMap<TSESTree.Node, TSESTree.Node>) {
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

  return { nearestScope, parentScope }
}

/**
 * Track variable declarations, destructuring bindings, reassignments, and lexical scopes inside a test body
 * so reused names (`let res`, separate `test.step` blocks, shadowing) never steal assertions across calls.
 */
export function createVarScopeTracker(root: TSESTree.Node): VarScopeTracker {
  const parents = buildParentMap(root)
  const { nearestScope, parentScope } = createScopeNavigator(root, parents)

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

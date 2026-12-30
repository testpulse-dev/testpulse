import { readFile, stat } from 'fs/promises'
import path from 'path'
import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import { isJsxFile } from './jsx.js'
import { extractReceiverTypes } from './playwright-model.js'
import {
  isExpectAssertionCall,
  rootIdentifierName,
  sliceRange,
  unwrapExpectChain,
  unwrapExpectPropertyAssertion,
} from './ts-ast-utils.js'

export interface TsMethodInfo {
  directAssert: boolean
  directBodyAssert: boolean
  calls: Array<{ receiverType: string | null; method: string }>
}

export interface TsProjectIndex {
  /** 'yes' asserts, 'no' defined in project and does not assert, 'unknown' not in indexed project sources. */
  asserts(className: string | null, method: string): 'yes' | 'no' | 'unknown'
  /** 'yes' inspects response body/fields (not just status), 'no' defined and only checks status or nothing, 'unknown' external. */
  assertsBody(className: string | null, method: string): 'yes' | 'no' | 'unknown'
  classes: Set<string>
  getParsed?: (filePath: string) => TSESTree.Program | undefined
}

export interface TsIndexOptions {
  maxDepth?: number // default: 6
  maxFiles?: number // default: 2000
  /** If provided, retain parsed ASTs only for these files and drop helper ASTs after indexing. */
  retainAstFor?: ReadonlySet<string>
}

interface InternalCall {
  receiverType: string | null
  method: string
  isUnqualified: boolean
}

interface DefEntry extends TsMethodInfo {
  id: number
  className: string | null
  name: string
  internalCalls: InternalCall[]
}

const MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_DEPTH = 6
const DEFAULT_MAX_FILES = 2000

const WAIT_ASSERT = /^waitFor(?!Timeout\b)/
const NOISE_IDENTIFIERS = new Set([
  'expect', 'assert', 'console', 'Math', 'JSON', 'Date', 'Promise',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Set', 'Map',
  'RegExp', 'Error', 'URL', 'URLSearchParams', 'Buffer',
  'require', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'fetch'
])

function isStatusOnlySubjectText(text: string): boolean {
  const cleaned = text.replace(/^await\s+/, '').trim()
  return /^(?:[\w$.]+\.)?(?:status|statusCode|ok)(?:\(\s*\))?$/i.test(cleaned)
}

function isBodyStatusFieldCheck(subjectText: string, firstArg: TSESTree.Node | undefined): boolean {
  const cleaned = subjectText.replace(/^await\s+/, '').trim()
  if (/\.body\.(?:status|statusCode|ok)$/i.test(cleaned)) return true
  if (!/\.status$/i.test(cleaned)) return false
  // Explicit HTTP response identifiers (res.status, response.status) are HTTP status unless asserted against non-numeric value
  if (firstArg && firstArg.type === 'Literal' && typeof firstArg.value === 'string') return true
  if (/^(?:body|data|payload|user|order|item|record|result)\./i.test(cleaned)) return true
  return false
}

function isItsStatusChain(node: TSESTree.Node): boolean {
  let cur: TSESTree.Node = node
  for (let i = 0; i < 10; i++) {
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

function analyzeMethodBody(
  body: TSESTree.Node,
  source: string,
  currentClassName: string | null,
  superClassName: string | null,
  classFieldTypes: Map<string, string>,
  fileReceiverTypes: Map<string, string>
): { directAssert: boolean; directBodyAssert: boolean; calls: Array<{ receiverType: string | null; method: string }>; internalCalls: InternalCall[] } {
  let directAssert = false
  let directBodyAssert = false

  const localTypes = new Map<string, string>(fileReceiverTypes)
  for (const [k, v] of extractReceiverTypes(body)) localTypes.set(k, v)

  const seenCalls = new Set<string>()
  const calls: Array<{ receiverType: string | null; method: string }> = []
  const internalCalls: InternalCall[] = []

  const addCall = (receiverType: string | null, method: string, isUnqualified: boolean) => {
    const key = `${receiverType ?? ''}|${method}|${isUnqualified ? 1 : 0}`
    if (seenCalls.has(key)) return
    seenCalls.add(key)
    calls.push({ receiverType, method })
    internalCalls.push({ receiverType, method, isUnqualified })
  }

  simpleTraverse(body, {
    enter(node) {
      if (node.type === 'MemberExpression') {
        const propAssert = unwrapExpectPropertyAssertion(node)
        if (propAssert) {
          directAssert = true
          const subjectText = sliceRange(source, propAssert.subject)
          if (!isStatusOnlySubjectText(subjectText) || isBodyStatusFieldCheck(subjectText, undefined)) {
            directBodyAssert = true
          }
        }
        return
      }
      if (node.type !== 'CallExpression') return

      const root = rootIdentifierName(node)
      if (root === 'expect') {
        if (isExpectAssertionCall(node)) {
          directAssert = true
          if (node.callee.type === 'MemberExpression' && node.callee.property.type === 'Identifier') {
            const matcher = node.callee.property.name
            const expectInfo = unwrapExpectChain(node.callee.object as TSESTree.Node)
            if (expectInfo && matcher !== 'toBeOK') {
              const subjectText = sliceRange(source, expectInfo.subject)
              const firstArg = node.arguments[0] as TSESTree.Node | undefined
              if (!isStatusOnlySubjectText(subjectText) || isBodyStatusFieldCheck(subjectText, firstArg)) {
                directBodyAssert = true
              }
            }
          }
        }
        return
      }

      if (root === 'assert') {
        directAssert = true
        const assertMethod =
          node.callee.type === 'MemberExpression' && node.callee.property.type === 'Identifier'
            ? node.callee.property.name
            : null
        if (assertMethod === 'equal' || assertMethod === 'strictEqual' || assertMethod === 'deepEqual' || assertMethod === 'deepStrictEqual') {
          const subjectText = sliceRange(source, node.arguments[0] as TSESTree.Node | undefined)
          const secondArg = node.arguments[1] as TSESTree.Node | undefined
          if (subjectText && (!isStatusOnlySubjectText(subjectText) || isBodyStatusFieldCheck(subjectText, secondArg))) {
            directBodyAssert = true
          }
        } else {
          const argsText = node.arguments
            .map(a => sliceRange(source, a))
            .join(' ')
          if (argsText && !isStatusOnlySubjectText(argsText)) {
            directBodyAssert = true
          }
        }
        return
      }

      if (node.callee.type === 'Identifier') {
        const name = node.callee.name
        if (WAIT_ASSERT.test(name)) {
          directAssert = true
        }
        if (!NOISE_IDENTIFIERS.has(name)) {
          addCall(null, name, true)
        }
        return
      }

      if (node.callee.type === 'MemberExpression' && node.callee.property.type === 'Identifier') {
        const method = node.callee.property.name
        if (method === 'should') {
          directAssert = true
          if (!isItsStatusChain(node.callee.object as TSESTree.Node)) {
            directBodyAssert = true
          }
        } else if (method === 'toPass' || WAIT_ASSERT.test(method)) {
          directAssert = true
        }

        const obj = node.callee.object
        let receiverType: string | null = null

        if (obj.type === 'ThisExpression') {
          receiverType = currentClassName
        } else if (obj.type === 'Super') {
          receiverType = superClassName
        } else if (
          obj.type === 'MemberExpression' &&
          obj.object.type === 'ThisExpression' &&
          obj.property.type === 'Identifier'
        ) {
          receiverType = classFieldTypes.get(obj.property.name) ?? null
        } else if (obj.type === 'Identifier') {
          if (NOISE_IDENTIFIERS.has(obj.name)) return
          receiverType = localTypes.get(obj.name) ?? (/^[A-Z]/.test(obj.name) ? obj.name : null)
        } else if (obj.type === 'NewExpression' && obj.callee.type === 'Identifier') {
          receiverType = obj.callee.name
        }

        addCall(receiverType, method, false)
      }
    }
  })

  return { directAssert, directBodyAssert, calls, internalCalls }
}

function classNameFromPath(filePath: string): string | null {
  const base = path.basename(filePath).replace(/\.[cm]?[jt]sx?$/i, '')
  return /^[A-Za-z_$][\w$]*$/.test(base) ? base : null
}

function collectClassFieldTypes(clsNode: TSESTree.ClassDeclaration | TSESTree.ClassExpression): Map<string, string> {
  const fields = new Map<string, string>()
  for (const [k, v] of extractReceiverTypes(clsNode)) {
    fields.set(k, v)
  }
  simpleTraverse(clsNode, {
    enter(node) {
      if (
        node.type === 'AssignmentExpression' &&
        node.left.type === 'MemberExpression' &&
        node.left.object.type === 'ThisExpression' &&
        node.left.property.type === 'Identifier'
      ) {
        let rhs: TSESTree.Node = node.right
        if (rhs.type === 'AwaitExpression') rhs = rhs.argument
        if (rhs.type === 'NewExpression' && rhs.callee.type === 'Identifier') {
          fields.set(node.left.property.name, rhs.callee.name)
        }
      }
    }
  })
  return fields
}

export async function buildTsProjectIndex(paths: string[], opts?: TsIndexOptions): Promise<TsProjectIndex> {
  const maxDepth = opts?.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxFiles = opts?.maxFiles ?? DEFAULT_MAX_FILES

  const defs: DefEntry[] = []
  const parsedByPath = new Map<string, TSESTree.Program>()
  const retainSet = opts?.retainAstFor
    ? new Set([...opts.retainAstFor].map(f => path.resolve(f)))
    : null
  const superClassMap = new Map<string, string>()
  const classes = new Set<string>()
  let nextId = 1

  const addDef = (
    className: string | null,
    name: string,
    body: TSESTree.Node,
    source: string,
    superClassName: string | null,
    classFieldTypes: Map<string, string>,
    fileReceiverTypes: Map<string, string>
  ) => {
    const analyzed = analyzeMethodBody(body, source, className, superClassName, classFieldTypes, fileReceiverTypes)
    defs.push({
      id: nextId++,
      className,
      name,
      directAssert: analyzed.directAssert,
      directBodyAssert: analyzed.directBodyAssert,
      calls: analyzed.calls,
      internalCalls: analyzed.internalCalls
    })
  }

  const indexClass = (
    clsNode: TSESTree.ClassDeclaration | TSESTree.ClassExpression,
    className: string | null,
    source: string,
    fileReceiverTypes: Map<string, string>
  ) => {
    if (className) classes.add(className)
    const superClassName = clsNode.superClass?.type === 'Identifier' ? clsNode.superClass.name : null
    if (className && superClassName) superClassMap.set(className, superClassName)
    const fieldTypes = collectClassFieldTypes(clsNode)

    for (const elem of clsNode.body.body) {
      if (
        elem.type === 'MethodDefinition' &&
        elem.kind !== 'constructor' &&
        elem.key.type === 'Identifier' &&
        elem.value.body
      ) {
        addDef(className, elem.key.name, elem.value.body, source, superClassName, fieldTypes, fileReceiverTypes)
      } else if (
        elem.type === 'PropertyDefinition' &&
        elem.key.type === 'Identifier' &&
        elem.value &&
        (elem.value.type === 'ArrowFunctionExpression' || elem.value.type === 'FunctionExpression')
      ) {
        addDef(className, elem.key.name, elem.value.body, source, superClassName, fieldTypes, fileReceiverTypes)
      }
    }
  }

  let indexedFiles = 0
  for (const p of paths) {
    if (indexedFiles >= maxFiles) break
    if (/\.d\.[cm]?ts$/i.test(p)) continue
    try {
      const st = await stat(p)
      if (!st.isFile() || st.size > MAX_BYTES) continue
      const source = await readFile(p, 'utf-8')
      const ast = parse(source, { loc: true, range: true, jsx: isJsxFile(p) })
      const resolvedPath = path.resolve(p)
      if (!retainSet || retainSet.has(resolvedPath)) {
        parsedByPath.set(resolvedPath, ast)
      }
      indexedFiles++

      const fileReceiverTypes = extractReceiverTypes(ast)
      const emptyFields = new Map<string, string>()

      for (const stmt of ast.body) {
        let decl: TSESTree.Node = stmt
        let isDefaultExport = false
        if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
          decl = stmt.declaration
        } else if (stmt.type === 'ExportDefaultDeclaration') {
          decl = stmt.declaration
          isDefaultExport = true
        }

        if (decl.type === 'ClassDeclaration') {
          const name = decl.id?.name ?? (isDefaultExport ? classNameFromPath(p) : null)
          indexClass(decl, name, source, fileReceiverTypes)
        } else if (decl.type === 'ClassExpression') {
          const name = decl.id?.name ?? (isDefaultExport ? classNameFromPath(p) : null)
          indexClass(decl, name, source, fileReceiverTypes)
        } else if (decl.type === 'FunctionDeclaration' && decl.id?.name && decl.body) {
          addDef(null, decl.id.name, decl.body, source, null, emptyFields, fileReceiverTypes)
        } else if (decl.type === 'VariableDeclaration') {
          for (const v of decl.declarations) {
            if (v.id.type !== 'Identifier' || !v.init) continue
            const varName = v.id.name
            if (v.init.type === 'ArrowFunctionExpression' || v.init.type === 'FunctionExpression') {
              addDef(null, varName, v.init.body, source, null, emptyFields, fileReceiverTypes)
            } else if (v.init.type === 'ClassExpression') {
              indexClass(v.init, v.init.id?.name ?? varName, source, fileReceiverTypes)
            } else if (v.init.type === 'ObjectExpression') {
              for (const prop of v.init.properties) {
                if (
                  prop.type === 'Property' &&
                  prop.key.type === 'Identifier' &&
                  (prop.value.type === 'FunctionExpression' || prop.value.type === 'ArrowFunctionExpression')
                ) {
                  addDef(varName, prop.key.name, prop.value.body, source, null, emptyFields, fileReceiverTypes)
                }
              }
            }
          }
        }
      }
    } catch {
      /* unreadable or unparseable file: skip */
    }
  }

  const byClassMethod = new Map<string, DefEntry[]>()
  const byMethod = new Map<string, DefEntry[]>()
  const topLevelByName = new Map<string, DefEntry[]>()

  for (const d of defs) {
    if (d.className) {
      const k = `${d.className}.${d.name}`
      const arr = byClassMethod.get(k) ?? []
      arr.push(d)
      byClassMethod.set(k, arr)
    } else {
      const top = topLevelByName.get(d.name) ?? []
      top.push(d)
      topLevelByName.set(d.name, top)
    }
    const all = byMethod.get(d.name) ?? []
    all.push(d)
    byMethod.set(d.name, all)
  }

  const resolveClassMethod = (cls: string, method: string): DefEntry[] | undefined => {
    let cur: string | undefined = cls
    const seen = new Set<string>()
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const list = byClassMethod.get(`${cur}.${method}`)
      if (list && list.length > 0) return list
      cur = superClassMap.get(cur)
    }
    return undefined
  }

  // Cycle- and depth-safe memoization per (def.id, checkBody):
  // - trueHops stores the shortest known hop count from `def` to a direct assertion.
  // - falseAtDepth stores the smallest depth where `def` returned false without hitting any cycle.
  const trueHops = new Map<string, number>()
  const falseAtDepth = new Map<string, number>()

  type EvalResult = { ok: boolean; hops: number; hitCycle: boolean }

  const evalDef = (def: DefEntry, checkBody: boolean, depth: number, visited: Set<number>): EvalResult => {
    if (visited.has(def.id)) return { ok: false, hops: 0, hitCycle: true }
    const key = `${def.id}:${checkBody ? 1 : 0}`
    if (checkBody ? def.directBodyAssert : def.directAssert) {
      trueHops.set(key, 0)
      return { ok: true, hops: 0, hitCycle: false }
    }
    const knownTrue = trueHops.get(key)
    if (knownTrue !== undefined && depth + knownTrue <= maxDepth) {
      return { ok: true, hops: knownTrue, hitCycle: false }
    }
    if (depth >= maxDepth) return { ok: false, hops: 0, hitCycle: false }
    const knownFalseDepth = falseAtDepth.get(key)
    if (knownFalseDepth !== undefined && depth >= knownFalseDepth) {
      return { ok: false, hops: 0, hitCycle: false }
    }

    visited.add(def.id)
    let hitCycle = false
    const evalAllTargets = (targets: DefEntry[] | undefined): number | null => {
      if (!targets || targets.length === 0) return null
      let allOk = true
      let maxH = 0
      for (const t of targets) {
        const r = evalDef(t, checkBody, depth + 1, visited)
        if (!r.ok) {
          allOk = false
          if (r.hitCycle) hitCycle = true
          break
        }
        if (r.hops > maxH) maxH = r.hops
      }
      if (!allOk) return null
      const h = maxH + 1
      const prev = trueHops.get(key)
      if (prev === undefined || h < prev) trueHops.set(key, h)
      return h
    }
    try {
      for (const call of def.internalCalls) {
        if (call.receiverType !== null) {
          const targets = resolveClassMethod(call.receiverType, call.method)
          if (targets) {
            for (const t of targets) {
              const r = evalDef(t, checkBody, depth + 1, visited)
              if (r.ok) {
                const h = r.hops + 1
                const prev = trueHops.get(key)
                if (prev === undefined || h < prev) trueHops.set(key, h)
                return { ok: true, hops: h, hitCycle: false }
              }
              if (r.hitCycle) hitCycle = true
            }
          }
        } else if (call.isUnqualified) {
          const topTargets = topLevelByName.get(call.method)
          if (topTargets && topTargets.length > 0) {
            for (const t of topTargets) {
              const r = evalDef(t, checkBody, depth + 1, visited)
              if (r.ok) {
                const h = r.hops + 1
                const prev = trueHops.get(key)
                if (prev === undefined || h < prev) trueHops.set(key, h)
                return { ok: true, hops: h, hitCycle: false }
              }
              if (r.hitCycle) hitCycle = true
            }
          } else {
            const h = evalAllTargets(byMethod.get(call.method))
            if (h !== null) return { ok: true, hops: h, hitCycle: false }
          }
        } else {
          const h = evalAllTargets(byMethod.get(call.method))
          if (h !== null) return { ok: true, hops: h, hitCycle: false }
        }
      }
      if (!hitCycle) {
        const prev = falseAtDepth.get(key)
        if (prev === undefined || depth < prev) falseAtDepth.set(key, depth)
      }
      return { ok: false, hops: 0, hitCycle }
    } finally {
      visited.delete(def.id)
    }
  }

  const lookup = (className: string | null, method: string, checkBody: boolean): 'yes' | 'no' | 'unknown' => {
    if (className !== null) {
      const targets = resolveClassMethod(className, method)
      if (!targets || targets.length === 0) return 'unknown'
      return targets.some(t => evalDef(t, checkBody, 0, new Set()).ok) ? 'yes' : 'no'
    }

    const targets = byMethod.get(method)
    if (!targets || targets.length === 0) return 'unknown'

    let yesCount = 0
    let noCount = 0
    for (const t of targets) {
      if (evalDef(t, checkBody, 0, new Set()).ok) yesCount++
      else noCount++
    }
    if (yesCount > 0 && noCount > 0) return 'unknown'
    return yesCount > 0 ? 'yes' : 'no'
  }

  return {
    classes,
    getParsed(filePath: string) {
      return parsedByPath.get(path.resolve(filePath))
    },
    asserts(className, method) {
      return lookup(className, method, false)
    },
    assertsBody(className, method) {
      return lookup(className, method, true)
    }
  }
}

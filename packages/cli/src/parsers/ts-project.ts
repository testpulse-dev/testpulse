import { readFile, stat } from 'fs/promises'
import path from 'path'
import { parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import type { TSESTree } from '@typescript-eslint/typescript-estree'
import { isJsxFile } from './jsx.js'
import { extractReceiverTypes } from './playwright-model.js'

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

function findExpectSubject(node: TSESTree.Node): TSESTree.Node | null {
  let cur: TSESTree.Node = node
  for (let i = 0; i < 20; i++) {
    if (cur.type === 'CallExpression' && cur.callee.type === 'Identifier' && cur.callee.name === 'expect') {
      return (cur.arguments[0] as TSESTree.Node) ?? null
    }
    if (
      cur.type === 'CallExpression' &&
      cur.callee.type === 'MemberExpression' &&
      cur.callee.object.type === 'Identifier' &&
      cur.callee.object.name === 'expect'
    ) {
      return (cur.arguments[0] as TSESTree.Node) ?? null
    }
    if (cur.type === 'MemberExpression') {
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

function isStatusOnlySubjectText(text: string): boolean {
  const cleaned = text.replace(/^await\s+/, '').trim()
  return /^(?:[\w$.]+\.)?(?:status|statusCode|ok)(?:\(\s*\))?$/i.test(cleaned)
}

function isBodyStatusFieldCheck(subjectText: string, firstArg: TSESTree.Node | undefined): boolean {
  const cleaned = subjectText.replace(/^await\s+/, '').trim()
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
      if (node.type !== 'CallExpression') return

      const root = rootIdentifier(node)
      if (root === 'expect') {
        directAssert = true
        if (node.callee.type === 'MemberExpression' && node.callee.property.type === 'Identifier') {
          const matcher = node.callee.property.name
          const subject = findExpectSubject(node.callee.object as TSESTree.Node)
          if (subject && matcher !== 'toBeOK') {
            const subjectText = subject.range ? source.slice(subject.range[0], subject.range[1]) : ''
            const firstArg = node.arguments[0] as TSESTree.Node | undefined
            if (!isStatusOnlySubjectText(subjectText) || isBodyStatusFieldCheck(subjectText, firstArg)) {
              directBodyAssert = true
            }
          }
        }
        return
      }

      if (root === 'assert') {
        directAssert = true
        const argsText = node.arguments
          .map(a => (a.range ? source.slice(a.range[0], a.range[1]) : ''))
          .join(' ')
        if (argsText && !isStatusOnlySubjectText(argsText)) {
          directBodyAssert = true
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
      parsedByPath.set(p, ast)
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

  const evalDef = (def: DefEntry, checkBody: boolean, depth: number, visited: Set<number>): boolean => {
    if (visited.has(def.id)) return false
    if (checkBody ? def.directBodyAssert : def.directAssert) return true
    if (depth >= maxDepth) return false

    visited.add(def.id)
    try {
      for (const call of def.internalCalls) {
        if (call.receiverType !== null) {
          const targets = resolveClassMethod(call.receiverType, call.method)
          if (targets && targets.some(t => evalDef(t, checkBody, depth + 1, visited))) {
            return true
          }
        } else if (call.isUnqualified) {
          const topTargets = topLevelByName.get(call.method)
          if (topTargets && topTargets.length > 0) {
            if (topTargets.some(t => evalDef(t, checkBody, depth + 1, visited))) return true
          } else {
            const anyTargets = byMethod.get(call.method)
            if (anyTargets && anyTargets.length > 0 && anyTargets.every(t => evalDef(t, checkBody, depth + 1, visited))) {
              return true
            }
          }
        } else {
          const anyTargets = byMethod.get(call.method)
          if (anyTargets && anyTargets.length > 0 && anyTargets.every(t => evalDef(t, checkBody, depth + 1, visited))) {
            return true
          }
        }
      }
      return false
    } finally {
      visited.delete(def.id)
    }
  }

  const lookup = (className: string | null, method: string, checkBody: boolean): 'yes' | 'no' | 'unknown' => {
    if (className !== null) {
      const targets = resolveClassMethod(className, method)
      if (!targets || targets.length === 0) return 'unknown'
      return targets.some(t => evalDef(t, checkBody, 0, new Set())) ? 'yes' : 'no'
    }

    const targets = byMethod.get(method)
    if (!targets || targets.length === 0) return 'unknown'

    let yesCount = 0
    let noCount = 0
    for (const t of targets) {
      if (evalDef(t, checkBody, 0, new Set())) yesCount++
      else noCount++
    }
    if (yesCount > 0 && noCount > 0) return 'unknown'
    return yesCount > 0 ? 'yes' : 'no'
  }

  return {
    classes,
    getParsed(filePath: string) {
      return parsedByPath.get(filePath)
    },
    asserts(className, method) {
      return lookup(className, method, false)
    },
    assertsBody(className, method) {
      return lookup(className, method, true)
    }
  }
}

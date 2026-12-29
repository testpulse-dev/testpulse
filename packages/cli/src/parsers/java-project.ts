import { readFile, stat } from 'fs/promises'
import { parseJava, type JavaFile } from './java-model.js'
import { ASSERTION_CALL, WAIT_CALL, NO_THROW_NAME, receiverTypes } from './selenium-java.js'

/**
 * Cross-file knowledge for Java tests: which project methods (page object actions, step helpers) contain an
 * assertion or a fail-on-timeout wait, directly or through other project methods. Propagation runs along
 * (className, methodName) edges; unqualified fallback applies only when the receiver class cannot be resolved
 * and all scanned definitions with that name agree.
 */
export interface JavaProjectIndex {
  /** 'yes' asserts, 'no' defined in the project and does not, 'unknown' not defined in the scanned sources (or ambiguous). */
  asserts(className: string | null, method: string): 'yes' | 'no' | 'unknown'
  classes: Set<string>
  getParsed?: (filePath: string) => JavaFile | undefined
}

interface CallEdge { cls: string | null; method: string; unqualified: boolean }
interface Def { key: string; cls: string | null; name: string; direct: boolean; calls: CallEdge[] }

const MAX_BYTES = 2 * 1024 * 1024
const ASSERTION_THROW = /\bthrow\s+new\s+(?:[\w.]*\.)?(?:AssertionError|AssertionFailedError)\b/
const CALL_EXPR = /(?:\bnew\s+([A-Z]\w{0,200})\s*\([^()]{0,200}\)\s*\.\s*|\b([A-Za-z_]\w{0,200})\s*\.\s*)?\b([a-zA-Z_]\w{0,200})\s{0,20}\(/g
const NOISE = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'super', 'this', 'assert'])

const classKey = (cls: string, method: string): string => `${cls}\0${method}`

function extractCalls(body: string, cls: string | null, types: Map<string, string>): CallEdge[] {
  const calls: CallEdge[] = []
  for (const m of body.matchAll(CALL_EXPR)) {
    const newCls = m[1]
    const recv = m[2]
    const method = m[3]
    if (!newCls && !recv) {
      if (NOISE.has(method)) continue
      let k = (m.index ?? 0) - 1
      while (k >= 0 && (body[k] === ' ' || body[k] === '\t' || body[k] === '\r' || body[k] === '\n')) k--
      if (k >= 0 && body[k] === '.') continue // chained call like foo().bar(), not an unqualified same-class call
      calls.push({ cls: null, method, unqualified: true })
      continue
    }
    if (newCls) {
      calls.push({ cls: newCls, method, unqualified: false })
      continue
    }
    if (recv === 'this') {
      calls.push({ cls, method, unqualified: cls === null })
      continue
    }
    const resolved = types.get(recv) ?? (/^[A-Z]/.test(recv) ? recv : null)
    calls.push({ cls: resolved, method, unqualified: false })
  }
  return calls
}

export async function buildJavaIndex(paths: string[]): Promise<JavaProjectIndex> {
  const defs: Def[] = []
  const parsedByPath = new Map<string, JavaFile>()
  for (const p of paths) {
    try {
      if ((await stat(p)).size > MAX_BYTES) continue
      const f = parseJava(await readFile(p, 'utf-8'))
      parsedByPath.set(p, f)
      const fileTypes = receiverTypes(f.masked)
      for (const m of f.allMethods) {
        const localTypes = new Map(fileTypes)
        for (const [v, t] of receiverTypes(m.body)) localTypes.set(v, t)
        const key = f.className ? classKey(f.className, m.name) : `anon:${p}\0${m.name}`
        const direct = ASSERTION_CALL.test(m.body) || WAIT_CALL.test(m.body) || ASSERTION_THROW.test(m.body)
        defs.push({ key, cls: f.className, name: m.name, direct, calls: extractCalls(m.body, f.className, localTypes) })
      }
    } catch { /* unreadable file: skip */ }
  }

  const state = new Map<string, boolean>()
  const defsByName = new Map<string, Def[]>()
  for (const d of defs) {
    state.set(d.key, (state.get(d.key) ?? false) || d.direct)
    const bucket = defsByName.get(d.name) ?? []
    bucket.push(d)
    defsByName.set(d.name, bucket)
  }

  const unambiguousVerdict = (method: string): 'yes' | 'no' | 'unknown' => {
    const bucket = defsByName.get(method)
    if (!bucket || bucket.length === 0) return 'unknown'
    let sawTrue = false
    let sawFalse = false
    for (const d of bucket) {
      if (state.get(d.key)) sawTrue = true
      else sawFalse = true
      if (sawTrue && sawFalse) return 'unknown'
    }
    return sawTrue ? 'yes' : 'no'
  }

  // Propagate assertions along (className, methodName) edges; use global fallback only when unresolved and unambiguous.
  for (let round = 0; round < 10; round++) {
    let changed = false
    for (const d of defs) {
      if (state.get(d.key)) continue
      const assertsViaCall = d.calls.some(call => {
        if (call.cls !== null) {
          const target = classKey(call.cls, call.method)
          return target !== d.key && state.get(target) === true
        }
        if (call.unqualified && d.cls !== null) {
          const sameCls = classKey(d.cls, call.method)
          if (state.has(sameCls)) return sameCls !== d.key && state.get(sameCls) === true
        }
        return call.method !== d.name && unambiguousVerdict(call.method) === 'yes'
      })
      if (assertsViaCall) {
        state.set(d.key, true)
        changed = true
      }
    }
    if (!changed) break
  }

  const classes = new Set(defs.map(d => d.cls).filter((c): c is string => !!c))
  return {
    classes,
    getParsed(filePath) {
      return parsedByPath.get(filePath)
    },
    asserts(cls, method) {
      if (cls !== null) {
        const k = classKey(cls, method)
        if (state.has(k)) return state.get(k) ? 'yes' : 'no'
        return 'unknown'
      }
      return unambiguousVerdict(method)
    }
  }
}
export { NO_THROW_NAME }

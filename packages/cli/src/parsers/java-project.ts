import { readFile, stat } from 'fs/promises'
import { parseJava, type JavaFile } from './java-model.js'
import { ASSERTION_CALL, WAIT_CALL, NO_THROW_NAME } from './selenium-java.js'

/**
 * Cross-file knowledge for Java tests: which project methods (page object actions, step helpers) contain an
 * assertion or a fail-on-timeout wait, directly or through other project methods. Lookup is by class when the
 * receiver's type is known and by method name otherwise.
 */
export interface JavaProjectIndex {
  /** 'yes' asserts, 'no' defined in the project and does not, 'unknown' not defined in the scanned sources. */
  asserts(className: string | null, method: string): 'yes' | 'no' | 'unknown'
  classes: Set<string>
  getParsed?: (filePath: string) => JavaFile | undefined
}

interface Def { cls: string | null; name: string; direct: boolean; calls: Set<string> }

const MAX_BYTES = 2 * 1024 * 1024
const CALL_NAME = /\b([a-zA-Z_]\w{0,200})\s{0,20}\(/g
const NOISE = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'super', 'this', 'assert'])

export async function buildJavaIndex(paths: string[]): Promise<JavaProjectIndex> {
  const defs: Def[] = []
  const parsedByPath = new Map<string, JavaFile>()
  for (const p of paths) {
    try {
      if ((await stat(p)).size > MAX_BYTES) continue
      const f = parseJava(await readFile(p, 'utf-8'))
      parsedByPath.set(p, f)
      for (const m of f.allMethods) {
        const calls = new Set<string>()
        for (const c of m.body.matchAll(CALL_NAME)) if (!NOISE.has(c[1])) calls.add(c[1])
        defs.push({ cls: f.className, name: m.name, direct: ASSERTION_CALL.test(m.body) || WAIT_CALL.test(m.body) || /\bthrow\s+new\b/.test(m.body), calls })
      }
    } catch { /* unreadable file: skip */ }
  }

  const names = new Set(defs.map(d => d.name))
  const byName = new Map<string, boolean>()
  for (const d of defs) byName.set(d.name, (byName.get(d.name) ?? false) || d.direct)
  // propagate: a method that calls an asserting project method asserts too (a few rounds are enough for page objects)
  for (let round = 0; round < 5; round++) {
    let changed = false
    for (const d of defs) {
      if (byName.get(d.name)) continue
      if ([...d.calls].some(c => c !== d.name && byName.get(c))) { byName.set(d.name, true); changed = true }
    }
    if (!changed) break
  }
  const byClass = new Map<string, boolean>()
  for (const d of defs) {
    const asserts = d.direct || [...d.calls].some(c => c !== d.name && byName.get(c))
    if (d.cls) byClass.set(`${d.cls}.${d.name}`, (byClass.get(`${d.cls}.${d.name}`) ?? false) || asserts)
  }
  const classes = new Set(defs.map(d => d.cls).filter((c): c is string => !!c))
  return {
    classes,
    getParsed(filePath) {
      return parsedByPath.get(filePath)
    },
    asserts(cls, method) {
      if (cls && byClass.has(`${cls}.${method}`)) return byClass.get(`${cls}.${method}`) ? 'yes' : 'no'
      if (!names.has(method)) return 'unknown'
      return byName.get(method) ? 'yes' : 'no'
    }
  }
}
export { NO_THROW_NAME }

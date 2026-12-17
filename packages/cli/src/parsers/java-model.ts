/**
 * Minimal Java source model for test files: no full parser, just enough structure to find annotated methods and
 * their bodies reliably. Comments and string contents are blanked out first so braces, keywords and assertion
 * names inside them cannot fool the matching; newlines are kept, so offsets still map to the real line numbers.
 */

export interface JavaMethod {
  name: string
  annotations: string[]      // e.g. ['Test', 'Given']
  annotationText: string     // raw annotation block (strings blanked), for `expected = ...` checks
  rawAnnotationText: string  // annotation block with comments blanked and strings kept
  line: number               // line of the first annotation
  bodyLine: number
  body: string               // masked body, without the outer braces
  rawBody?: string           // comment-blanked body with string literals preserved
}

export interface JavaFile {
  masked: string             // comments and string contents blanked
  noComments: string         // comments blanked, strings kept
  methods: JavaMethod[]      // annotated methods (tests, steps)
  allMethods: JavaMethod[]   // every method with a body, annotated or not (page object methods)
  className: string | null   // first top-level-looking class in the file
}

function scan(source: string, keepStrings: boolean): string {
  const out: string[] = []
  const n = source.length
  let i = 0
  const blank = (c: string) => (c === '\n' || c === '\r' ? c : ' ')
  while (i < n) {
    const c = source[i]
    const d = source[i + 1]
    if (c === '/' && d === '/') {
      while (i < n && source[i] !== '\n') { out.push(' '); i++ }
    } else if (c === '/' && d === '*') {
      out.push(' ', ' '); i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) { out.push(blank(source[i])); i++ }
      if (i < n) { out.push(' ', ' '); i += 2 }
    } else if (c === '"' && source.startsWith('"""', i)) {
      out.push('"', '"', '"'); i += 3
      while (i < n && !source.startsWith('"""', i)) { out.push(keepStrings ? source[i] : blank(source[i])); i++ }
      if (i < n) { out.push('"', '"', '"'); i += 3 }
    } else if (c === '"' || c === "'") {
      out.push(c); i++
      while (i < n && source[i] !== c && source[i] !== '\n') {
        if (source[i] === '\\' && i + 1 < n) { out.push(keepStrings ? source[i] : ' ', keepStrings ? source[i + 1] : ' '); i += 2; continue }
        out.push(keepStrings ? source[i] : ' '); i++
      }
      if (i < n && source[i] === c) { out.push(c); i++ }
    } else { out.push(c); i++ }
  }
  return out.join('')
}

// Every repetition below is bounded: this parser also runs on cloned third-party repositories, where a crafted file
// must not be able to make a regex (or a rescan per method) take quadratic time.
const ANNOTATION = /@[\w.]{1,200}(?:\s{0,200}\([^()]{0,1000}(?:\([^()]{0,300}\)[^()]{0,300}){0,5}\))?/y
const SIGNATURE = /(?:(?:public|protected|private|static|final|synchronized)\s{1,200}){0,6}[\w<>\[\],.?]{1,200}\s{1,200}(\w{1,200})\s{0,200}\([^()]{0,2000}\)\s{0,200}(?:throws\s{1,200}[\w.,\s]{1,500})?\{/y
const PLAIN_METHOD = /(?:(?:public|protected|private|static|final|synchronized)\s{1,200}){1,6}[\w<>\[\],.?]{1,200}\s{1,200}(\w{1,200})\s{0,200}\([^()]{0,2000}\)\s{0,200}(?:throws\s{1,200}[\w.,\s]{1,500})?\{|(?:^|[;{}][ \t\r\n]{0,200})[\w<>\[\],.?]{1,200}[ \t\r\n]{1,200}(\w{1,200})\s{0,200}\([^()]{0,2000}\)\s{0,200}(?:throws\s{1,200}[\w.,\s]{1,500})?\{/gm
const NOT_A_METHOD = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'return', 'new', 'else', 'try', 'do'])
/** Far above anything hand-written; stops generated or hostile files from multiplying the work. */
const MAX_METHODS = 3000
const MAX_BODY_CHARS = 200_000

/** Offset just after the opening brace -> offset of its closing brace, found in one pass. */
function braceMap(masked: string): Map<number, number> {
  const open: number[] = []
  const close = new Map<number, number>()
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '{') open.push(i + 1)
    else if (masked[i] === '}') { const o = open.pop(); if (o !== undefined) close.set(o, i) }
  }
  return close
}

function lineIndex(text: string): (offset: number) => number {
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return offset => {
    let lo = 0, hi = starts.length - 1
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1 }
    return lo + 1
  }
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i++
  return i
}

export function parseJava(source: string): JavaFile {
  const masked = scan(source, false)
  const noComments = scan(source, true)
  const closing = braceMap(masked)
  const lineAt = lineIndex(masked)
  const bodyOf = (from: number): { body: string; rawBody: string } | null => {
    const end = closing.get(from)
    if (end === undefined || end - from > MAX_BODY_CHARS) return null
    return { body: masked.slice(from, end), rawBody: noComments.slice(from, end) }
  }

  // Annotated methods: walk each run of annotations once, then require a method signature right after it.
  const methods: JavaMethod[] = []
  let at = masked.indexOf('@')
  while (at !== -1 && methods.length < MAX_METHODS) {
    let i = at
    for (;;) {
      ANNOTATION.lastIndex = i
      if (!ANNOTATION.test(masked)) break
      i = skipSpace(masked, ANNOTATION.lastIndex)
    }
    if (i === at) { at = masked.indexOf('@', at + 1); continue }
    SIGNATURE.lastIndex = i
    const sig = SIGNATURE.exec(masked)
    if (sig) {
      const bodies = bodyOf(SIGNATURE.lastIndex)
      if (bodies !== null) {
        const annotationText = masked.slice(at, i)
        methods.push({
          name: sig[1],
          annotations: [...annotationText.matchAll(/@([\w.]{1,200})/g)].map(a => a[1].split('.').pop() as string),
          annotationText,
          rawAnnotationText: noComments.slice(at, i),
          line: lineAt(at),
          bodyLine: lineAt(SIGNATURE.lastIndex),
          body: bodies.body,
          rawBody: bodies.rawBody
        })
      }
    }
    at = masked.indexOf('@', i) // everything before `i` has been consumed
  }

  // Every method with a body, annotated or not (page object methods).
  const allMethods: JavaMethod[] = []
  PLAIN_METHOD.lastIndex = 0
  let pm: RegExpExecArray | null
  while (allMethods.length < MAX_METHODS && (pm = PLAIN_METHOD.exec(masked)) !== null) {
    const name = pm[1] ?? pm[2]
    if (!name || NOT_A_METHOD.has(name)) { PLAIN_METHOD.lastIndex = pm.index + 1; continue }
    const bodies = bodyOf(PLAIN_METHOD.lastIndex)
    if (bodies !== null) allMethods.push({ name, annotations: [], annotationText: '', rawAnnotationText: '', line: lineAt(pm.index), bodyLine: lineAt(PLAIN_METHOD.lastIndex), body: bodies.body, rawBody: bodies.rawBody })
  }

  const cls = /\b(?:class|enum)\s{1,200}(\w{1,200})/.exec(masked)
  return { masked, noComments, methods, allMethods, className: cls ? cls[1] : null }
}

export function lineOf(text: string, offset: number): number {
  let l = 1
  for (let k = 0; k < offset && k < text.length; k++) if (text.charCodeAt(k) === 10) l++
  return l
}

/** Source with comments blanked (strings kept); works for any C-style language, template literals are not understood. */
export function stripComments(source: string): string {
  return scan(source, true)
}

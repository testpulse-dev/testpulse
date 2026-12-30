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
  classDisabled?: boolean    // true when enclosed by a @Disabled / @Ignore / @Test(enabled = false) type
}

export interface JavaFile {
  masked: string                          // comments and string contents blanked
  noComments: string                      // comments blanked, strings kept
  methods: JavaMethod[]                   // annotated methods (tests, steps)
  allMethods: JavaMethod[]                // every method with a body, annotated or not (page object methods)
  className: string | null                // first top-level-looking class in the file
  disabledRanges?: Array<[number, number]> // [start, end) offsets in `masked` of disabled classes & methods
}

const DISABLED_ANNOTATION_RE = /@(?:[\p{ID_Continue}$]{1,100}\.){0,20}(?:Disabled|Ignore)\b|\benabled\s{0,20}=\s{0,20}false\b/u

export function isJavaMethodDisabled(m: JavaMethod): boolean {
  return m.classDisabled === true || DISABLED_ANNOTATION_RE.test(m.annotationText)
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
      while (i < n && !source.startsWith('"""', i)) {
        if (source[i] === '\\' && i + 1 < n) {
          out.push(keepStrings ? source[i] : blank(source[i]), keepStrings ? source[i + 1] : blank(source[i + 1]))
          i += 2
          continue
        }
        out.push(keepStrings ? source[i] : blank(source[i])); i++
      }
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

// Bounded scanner constants: this parser also runs on cloned third-party repositories, so crafted headers
// must not trigger quadratic regex backtracking or scan the rest of the file.
const MAX_HEADER_SPAN = 4000
const MODIFIERS = new Set(['public', 'protected', 'private', 'static', 'final', 'synchronized', 'default', 'abstract', 'native', 'strictfp'])
const CLASS_MODIFIERS = new Set([...MODIFIERS, 'sealed'])
const TYPE_KEYWORDS = new Set(['class', 'interface', 'enum', 'record'])
const NOT_A_METHOD = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'return', 'new', 'else', 'try', 'do'])
const REJECT_RETURN_TYPE = new Set([...NOT_A_METHOD, 'throw', 'class', 'interface', 'enum', 'record', 'import', 'package', 'extends', 'implements', 'throws', 'case', 'super', 'this'])
const ANNOTATION_NAME_RE = /@([\p{ID_Start}_$][\p{ID_Continue}.$]{0,199})/gu
const UNICODE_IDENT_START = /[\p{ID_Start}_$]/u
const UNICODE_IDENT_PART = /[\p{ID_Continue}$]/u
/** Far above anything hand-written; stops generated or hostile files from multiplying the work. */
const MAX_METHODS = 3000
const MAX_BODY_CHARS = 200_000

interface DelimiterMaps {
  braces: Map<number, number> // offset just after `{` -> offset of matching `}`
  parens: Map<number, number> // offset of `(` -> offset just after matching `)`
  angles: Map<number, number> // offset of `<` -> offset just after matching `>`
}

/** Single-pass delimiter matcher so unclosed `(`, `<`, or `{` never causes rescanning. */
function delimiterMaps(masked: string): DelimiterMaps {
  const braceStack: number[] = []
  const parenStack: number[] = []
  const angleStack: number[] = []
  const braces = new Map<number, number>()
  const parens = new Map<number, number>()
  const angles = new Map<number, number>()
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{') { braceStack.push(i + 1); angleStack.length = 0 }
    else if (c === '}') { const o = braceStack.pop(); if (o !== undefined) braces.set(o, i); angleStack.length = 0 }
    else if (c === '(') parenStack.push(i)
    else if (c === ')') { const o = parenStack.pop(); if (o !== undefined) parens.set(o, i + 1) }
    else if (c === '<') angleStack.push(i)
    else if (c === '>') { const o = angleStack.pop(); if (o !== undefined) angles.set(o, i + 1) }
    else if (c === ';' || c === '=') angleStack.length = 0
  }
  return { braces, parens, angles }
}

export function lineIndex(text: string): (offset: number) => number {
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

function isIdentStart(c: string): boolean {
  const code = c.charCodeAt(0)
  if (code < 128) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36
  }
  return UNICODE_IDENT_START.test(c)
}

function isIdentPart(c: string): boolean {
  const code = c.charCodeAt(0)
  if (code < 128) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95 || code === 36
  }
  return UNICODE_IDENT_PART.test(c)
}

function identStep(text: string, i: number, check: (ch: string) => boolean): number {
  if (i >= text.length) return 0
  const code = text.charCodeAt(i)
  if (code < 128) return check(text[i]) ? 1 : 0
  const cp = text.codePointAt(i)
  if (cp === undefined) return 0
  const len = cp > 0xffff ? 2 : 1
  return check(text.slice(i, i + len)) ? len : 0
}

function readIdent(text: string, start: number): { word: string; end: number } | null {
  const firstLen = identStep(text, start, isIdentStart)
  if (firstLen === 0) return null
  let i = start + firstLen
  const limit = Math.min(text.length, start + 200)
  while (i < limit) {
    const step = identStep(text, i, isIdentPart)
    if (step === 0) break
    i += step
  }
  return { word: text.slice(start, i), end: i }
}

function lookupSpan(map: Map<number, number>, start: number): number {
  const end = map.get(start)
  return end !== undefined && end - start <= MAX_HEADER_SPAN ? end : -1
}

function skipAnnotation(text: string, start: number, delims: DelimiterMaps): number {
  if (text[start] !== '@') return -1
  let i = start + 1
  const firstLen = identStep(text, i, isIdentStart)
  if (firstLen === 0) return -1
  i += firstLen
  const limit = Math.min(text.length, start + 220)
  while (i < limit) {
    if (text[i] === '.') { i++; continue }
    const step = identStep(text, i, isIdentPart)
    if (step === 0) break
    i += step
  }
  const afterName = i
  const next = skipSpace(text, i)
  if (next < text.length && text[next] === '(') {
    return lookupSpan(delims.parens, next)
  }
  return afterName
}

function skipModifierOrNonSealed(text: string, i: number, modifiers: Set<string>): number {
  const mod = readIdent(text, i)
  if (!mod) return -1
  if (modifiers.has(mod.word)) return mod.end
  if (mod.word === 'non' && text.startsWith('-sealed', mod.end)) {
    const after = mod.end + '-sealed'.length
    if (identStep(text, after, isIdentPart) === 0) return after
  }
  return -1
}

function scanTypeBodySpan(
  masked: string,
  start: number,
  delims: DelimiterMaps
): { bodyStart: number; bodyEnd: number } | null {
  let i = skipSpace(masked, start)
  const kw = readIdent(masked, i)
  if (!kw || !TYPE_KEYWORDS.has(kw.word)) return null
  i = skipSpace(masked, kw.end)
  const nameTok = readIdent(masked, i)
  if (!nameTok) return null
  i = skipSpace(masked, nameTok.end)
  const limit = Math.min(masked.length, start + MAX_HEADER_SPAN)
  while (i < limit) {
    const ch = masked[i]
    if (ch === '{') {
      const bodyStart = i + 1
      const bodyEnd = delims.braces.get(bodyStart) ?? masked.length
      return { bodyStart, bodyEnd }
    }
    if (ch === ';' || ch === '}') return null
    if (ch === '(') {
      const end = lookupSpan(delims.parens, i)
      if (end === -1) return null
      i = end
      continue
    }
    if (ch === '<') {
      const end = lookupSpan(delims.angles, i)
      if (end === -1) return null
      i = end
      continue
    }
    i++
  }
  return null
}

function readType(text: string, start: number, delims: DelimiterMaps): { head: string; end: number } | null {
  const first = readIdent(text, start)
  if (!first) return null
  let i = first.end
  for (;;) {
    const dot = skipSpace(text, i)
    if (text[dot] !== '.') break
    const seg = readIdent(text, skipSpace(text, dot + 1))
    if (!seg) return null
    i = seg.end
  }
  let next = skipSpace(text, i)
  if (text[next] === '<') {
    const genEnd = lookupSpan(delims.angles, next)
    if (genEnd === -1) return null
    i = genEnd
    next = skipSpace(text, i)
  }
  while (text[next] === '[') {
    const rb = skipSpace(text, next + 1)
    if (text[rb] !== ']') return null
    i = rb + 1
    next = skipSpace(text, i)
  }
  return { head: first.word, end: i }
}

function scanMethodSignature(
  masked: string,
  start: number,
  delims: DelimiterMaps
): { name: string; bodyStart: number } | null {
  let i = skipSpace(masked, start)
  while (i < masked.length) {
    if (masked[i] === '@') {
      const annEnd = skipAnnotation(masked, i, delims)
      if (annEnd === -1) return null
      i = skipSpace(masked, annEnd)
      continue
    }
    const mod = readIdent(masked, i)
    if (mod && MODIFIERS.has(mod.word)) {
      i = skipSpace(masked, mod.end)
      continue
    }
    break
  }

  // Optional method-level type parameters, e.g. `<T>` or `<K, V extends Comparable<V>>`
  if (masked[i] === '<') {
    const tpEnd = lookupSpan(delims.angles, i)
    if (tpEnd === -1) return null
    i = skipSpace(masked, tpEnd)
  }

  const retType = readType(masked, i, delims)
  if (!retType || REJECT_RETURN_TYPE.has(retType.head)) return null
  i = skipSpace(masked, retType.end)

  const nameTok = readIdent(masked, i)
  if (!nameTok || NOT_A_METHOD.has(nameTok.word)) return null
  i = skipSpace(masked, nameTok.end)

  if (masked[i] !== '(') return null
  const paramsEnd = lookupSpan(delims.parens, i)
  if (paramsEnd === -1) return null
  i = skipSpace(masked, paramsEnd)

  const maybeThrows = readIdent(masked, i)
  if (maybeThrows?.word === 'throws') {
    i = skipSpace(masked, maybeThrows.end)
    for (;;) {
      const ex = readType(masked, i, delims)
      if (!ex) return null
      i = skipSpace(masked, ex.end)
      if (masked[i] !== ',') break
      i = skipSpace(masked, i + 1)
    }
  }

  if (masked[i] !== '{' || !delims.braces.has(i + 1)) return null
  return { name: nameTok.word, bodyStart: i + 1 }
}

function isInsideRanges(offset: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => offset >= start && offset < end)
}

export function parseJava(source: string): JavaFile {
  const masked = scan(source, false)
  const noComments = scan(source, true)
  const delims = delimiterMaps(masked)
  const lineAt = lineIndex(masked)
  const bodyOf = (from: number): { body: string; rawBody: string; end: number } | null => {
    const end = delims.braces.get(from)
    if (end === undefined || end - from > MAX_BODY_CHARS) return null
    return { body: masked.slice(from, end), rawBody: noComments.slice(from, end), end }
  }

  // Annotated types and methods: collect interleaved annotations & modifiers once per declaration.
  const methods: JavaMethod[] = []
  const seenAnnotatedBodyStarts = new Set<number>()
  const disabledClassRanges: Array<[number, number]> = []
  const disabledRanges: Array<[number, number]> = []
  let at = masked.indexOf('@')
  while (at !== -1 && methods.length < MAX_METHODS) {
    let i = at
    const annSpans: Array<[number, number]> = []
    while (i < masked.length) {
      if (masked[i] === '@') {
        const annEnd = skipAnnotation(masked, i, delims)
        if (annEnd === -1) break
        annSpans.push([i, annEnd])
        i = skipSpace(masked, annEnd)
        continue
      }
      const modEnd = skipModifierOrNonSealed(masked, i, CLASS_MODIFIERS)
      if (modEnd !== -1) {
        i = skipSpace(masked, modEnd)
        continue
      }
      break
    }
    if (annSpans.length === 0) { at = masked.indexOf('@', at + 1); continue }

    const annotationText = annSpans.map(([s, e]) => masked.slice(s, e)).join(' ')
    const typeSpan = scanTypeBodySpan(masked, i, delims)
    if (typeSpan) {
      if (DISABLED_ANNOTATION_RE.test(annotationText)) {
        disabledClassRanges.push([typeSpan.bodyStart, typeSpan.bodyEnd])
        disabledRanges.push([typeSpan.bodyStart, typeSpan.bodyEnd])
      }
      at = masked.indexOf('@', typeSpan.bodyStart)
      continue
    }

    const sig = scanMethodSignature(masked, i, delims)
    if (sig && !seenAnnotatedBodyStarts.has(sig.bodyStart)) {
      const bodies = bodyOf(sig.bodyStart)
      if (bodies !== null) {
        seenAnnotatedBodyStarts.add(sig.bodyStart)
        const classDisabled = isInsideRanges(sig.bodyStart, disabledClassRanges)
        const method: JavaMethod = {
          name: sig.name,
          annotations: [...annotationText.matchAll(ANNOTATION_NAME_RE)].map(a => a[1].split('.').pop() as string),
          annotationText,
          rawAnnotationText: annSpans.map(([s, e]) => noComments.slice(s, e)).join(' '),
          line: lineAt(at),
          bodyLine: lineAt(sig.bodyStart),
          body: bodies.body,
          rawBody: bodies.rawBody,
          classDisabled
        }
        methods.push(method)
        if (!classDisabled && isJavaMethodDisabled(method)) {
          disabledRanges.push([sig.bodyStart, bodies.end])
        }
      }
      at = masked.indexOf('@', sig.bodyStart)
      continue
    }
    at = masked.indexOf('@', Math.max(i, at + 1)) // everything before `i` has been consumed
  }

  // Every method with a body, annotated or not (page object methods).
  const allMethods: JavaMethod[] = []
  const seenBodyStarts = new Set<number>()
  for (let pos = 0; pos <= masked.length && allMethods.length < MAX_METHODS; ) {
    const sigStart = skipSpace(masked, pos)
    if (sigStart < masked.length) {
      const sig = scanMethodSignature(masked, sigStart, delims)
      if (sig && !seenBodyStarts.has(sig.bodyStart)) {
        const bodies = bodyOf(sig.bodyStart)
        if (bodies !== null) {
          seenBodyStarts.add(sig.bodyStart)
          allMethods.push({
            name: sig.name,
            annotations: [],
            annotationText: '',
            rawAnnotationText: '',
            line: lineAt(sigStart),
            bodyLine: lineAt(sig.bodyStart),
            body: bodies.body,
            rawBody: bodies.rawBody,
            classDisabled: isInsideRanges(sig.bodyStart, disabledClassRanges)
          })
        }
      }
    }
    let next = -1
    for (let k = pos; k < masked.length; k++) {
      const ch = masked[k]
      if (ch === ';' || ch === '{' || ch === '}') { next = k + 1; break }
    }
    if (next === -1) break
    pos = next
  }

  const cls = /\b(?:class|enum)\s{1,200}([\p{ID_Start}_$][\p{ID_Continue}$]{0,199})/u.exec(masked)
  return { masked, noComments, methods, allMethods, className: cls ? cls[1] : null, disabledRanges }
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

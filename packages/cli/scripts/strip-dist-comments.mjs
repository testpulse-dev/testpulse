// Strips comments and dead `//# sourceMappingURL=` footers from compiled `dist/**/*.js` files ONLY
// (never touching `.d.ts` files and strictly preserving `#!/usr/bin/env node` shebangs).
// Uses TypeScript's parser + scanner (already a direct dependency of testpulse) so regex literals,
// template literals, and strings containing `//` or `/*` are 100% preserved.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const PROTECTED_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail
])

function stripGapComments(gapText, isLeadingGap = false) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, gapText)
  let out = ''
  for (;;) {
    const token = scanner.scan()
    if (token === ts.SyntaxKind.EndOfFileToken) break
    const start = scanner.getTokenPos()
    const end = scanner.getTextPos()
    if (token === ts.SyntaxKind.SingleLineCommentTrivia) continue
    if (token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const comment = gapText.slice(start, end)
      out += comment.includes('\n') ? '\n' : ' '
      continue
    }
    out += gapText.slice(start, end)
  }
  const cleaned = out.replace(/[ \t]+(\r?\n)/g, '$1').replace(/(\r?\n){3,}/g, '$1$1')
  return isLeadingGap ? cleaned.replace(/^(?:[ \t]*\r?\n)+/, '') : cleaned
}

export function stripJsComments(source, filePath = 'file.js') {
  let shebang = ''
  let code = source
  if (code.startsWith('#!')) {
    const nl = code.indexOf('\n')
    if (nl === -1) return source
    shebang = code.slice(0, nl + 1)
    code = code.slice(nl + 1)
  }

  const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const protectedSpans = []
  const collect = node => {
    if (PROTECTED_KINDS.has(node.kind)) {
      protectedSpans.push([node.getStart(sf), node.end])
    }
    ts.forEachChild(node, collect)
  }
  collect(sf)
  protectedSpans.sort((a, b) => a[0] - b[0])

  let out = ''
  let cursor = 0
  for (const [start, end] of protectedSpans) {
    if (start > cursor) out += stripGapComments(code.slice(cursor, start), cursor === 0)
    if (end > cursor) {
      const s = Math.max(start, cursor)
      out += code.slice(s, end)
      cursor = end
    }
  }
  if (cursor < code.length) out += stripGapComments(code.slice(cursor), cursor === 0)

  return shebang + out
}

function walkJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkJsFiles(full, out)
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full)
    }
  }
  return out
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const defaultDist = fileURLToPath(new URL('../dist', import.meta.url))
  const targetDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultDist
  for (const file of walkJsFiles(targetDir)) {
    const before = readFileSync(file, 'utf-8')
    const after = stripJsComments(before, file)
    if (after !== before) writeFileSync(file, after, 'utf-8')
  }
}

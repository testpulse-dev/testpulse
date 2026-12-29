import { lstat, readFile } from 'fs/promises'
import path from 'path'
import { compileGlob, globSearchRoot, toPosixPath } from './utils/glob.js'
import { redactSecrets } from './utils/redact.js'
import { resolveRealIfInside, walkFiles } from './utils/walk.js'

const MAX_DOC_BYTES = 10 * 1024 * 1024
const SKIP_DOC_DIRS = new Set(['.git', 'node_modules'])
const DOC_EXTENSIONS = ['.txt', '.md', '.markdown', '.docx'] as const
const DOC_EXT_RE = /\.(txt|md|markdown|docx)$/i

export interface DocChunk {
  index: number
  heading: string | null
  text: string
}

export interface ParsedDoc {
  filename: string
  fullText: string
  chunks: DocChunk[]
  charCount: number
}

const CHUNK_SIZE = 2000

function chunkBySize(text: string, filename: string): DocChunk[] {
  const chunks: DocChunk[] = []
  let idx = 0
  for (let i = 0; i < text.length; i += CHUNK_SIZE) {
    const slice = text.slice(i, i + CHUNK_SIZE)
    chunks.push({ index: idx++, heading: idx === 1 ? filename : null, text: slice })
  }
  return chunks
}

export function chunkByHeadings(text: string): DocChunk[] {
  const headingRe = /^(#{1,3}[ \t]+.+|[A-Z][A-Z \t]{3,}[A-Z])$/gm
  const chunks: DocChunk[] = []
  let lastIdx = 0
  let lastHeading: string | null = null
  let chunkIndex = 0

  for (const m of text.matchAll(headingRe)) {
    if (m.index !== undefined && m.index > lastIdx) {
      const block = text.slice(lastIdx, m.index).trim()
      if (block.length > 0) {
        if (block.length > CHUNK_SIZE * 2) {
          for (const sub of chunkBySize(block, '')) {
            chunks.push({ index: chunkIndex++, heading: lastHeading, text: sub.text })
            lastHeading = null
          }
        } else {
          chunks.push({ index: chunkIndex++, heading: lastHeading, text: block })
        }
      }
    }
    lastHeading = m[0].replace(/^#+\s*/, '').trim()
    lastIdx = (m.index ?? 0) + m[0].length
  }

  const tail = text.slice(lastIdx).trim()
  if (tail.length > 0) {
    if (tail.length > CHUNK_SIZE * 2) {
      for (const sub of chunkBySize(tail, '')) {
        chunks.push({ index: chunkIndex++, heading: lastHeading, text: sub.text })
        lastHeading = null
      }
    } else {
      chunks.push({ index: chunkIndex++, heading: lastHeading, text: tail })
    }
  }

  return chunks.length > 0 ? chunks : chunkBySize(text, '')
}

async function parseTxt(filePath: string): Promise<string> {
  return await readFile(filePath, 'utf-8')
}

async function parseDocx(filePath: string): Promise<string> {
  let mod: typeof import('mammoth')
  try {
    mod = await import('mammoth')
  } catch {
    throw new Error('Parsing .docx files requires the optional "mammoth" dependency. Install it with: npm install mammoth')
  }
  const extractRawText = mod.extractRawText ?? (mod as unknown as { default?: { extractRawText?: typeof mod.extractRawText } }).default?.extractRawText
  if (typeof extractRawText !== 'function') {
    throw new Error('Optional "mammoth" dependency is installed but does not expose extractRawText')
  }
  const result = await extractRawText({ path: filePath })
  return result.value
}

async function parseMd(filePath: string): Promise<string> {
  return await readFile(filePath, 'utf-8')
}

export async function parseDocFile(filePath: string): Promise<ParsedDoc> {
  const ext = path.extname(filePath).toLowerCase()
  let fullText: string

  if (ext === '.docx') fullText = await parseDocx(filePath)
  else if (ext === '.md' || ext === '.markdown') fullText = await parseMd(filePath)
  else fullText = await parseTxt(filePath)
  fullText = redactSecrets(fullText) // uploaded and sent to an LLM as context

  const chunks = chunkByHeadings(fullText)

  return {
    filename: path.basename(filePath),
    fullText,
    chunks,
    charCount: fullText.length
  }
}

export async function findDocFiles(rootDir: string, pattern: string): Promise<string[]> {
  const abs = path.resolve(rootDir, pattern)
  const isGlob = pattern.includes('*') || pattern.includes('?')
  if (!isGlob) {
    try {
      const s = await lstat(abs)
      if (s.isSymbolicLink()) return []
      if ((await resolveRealIfInside(abs, rootDir)) === null) return []
      if (s.isFile()) return s.size <= MAX_DOC_BYTES && DOC_EXT_RE.test(abs) ? [abs] : []
      if (s.isDirectory()) {
        const walked = await walkFiles(abs, {
          skipDirs: SKIP_DOC_DIRS,
          maxBytes: MAX_DOC_BYTES,
          rootBoundary: rootDir,
          extensions: DOC_EXTENSIONS
        })
        return walked.map(w => w.absolutePath)
      }
    } catch { return [] }
  }

  const searchRoot = globSearchRoot(abs)
  if ((await resolveRealIfInside(searchRoot, rootDir)) === null) return []
  const match = compileGlob(toPosixPath(abs))
  const walked = await walkFiles(searchRoot, {
    skipDirs: SKIP_DOC_DIRS,
    maxBytes: MAX_DOC_BYTES,
    rootBoundary: rootDir,
    extensions: DOC_EXTENSIONS
  })
  return walked.filter(w => match(toPosixPath(w.absolutePath))).map(w => w.absolutePath)
}

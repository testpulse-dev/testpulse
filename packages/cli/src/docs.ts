import { lstat, readFile, readdir } from 'fs/promises'
import path from 'path'
import { compileGlob, globSearchRoot, toPosixPath } from './utils/glob.js'
import { redactSecrets } from './utils/redact.js'

const MAX_DOC_BYTES = 10 * 1024 * 1024
const SKIP_DOC_DIRS = new Set(['.git', 'node_modules'])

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

function chunkByHeadings(text: string): DocChunk[] {
  const headingRe = /^(#{1,3}\s.+|[A-Z][A-Z\s]{3,}[A-Z])$/gm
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
  const mod = await import('mammoth')
  const extractRawText = mod.extractRawText ?? mod.default?.extractRawText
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

async function* walkDocs(dir: string): AsyncGenerator<string> {
  let entries: string[]
  try { entries = await readdir(dir) } catch { return }
  for (const entry of entries) {
    if (SKIP_DOC_DIRS.has(entry)) continue
    const full = path.join(dir, entry)
    let s
    try { s = await lstat(full) } catch { continue }
    if (s.isSymbolicLink()) continue
    if (s.isDirectory()) {
      yield* walkDocs(full)
    } else if (s.isFile() && s.size <= MAX_DOC_BYTES && /\.(txt|md|markdown|docx)$/i.test(entry)) {
      yield full
    }
  }
}

export async function findDocFiles(rootDir: string, pattern: string): Promise<string[]> {
  const abs = path.isAbsolute(pattern) ? pattern : path.join(rootDir, pattern)
  const isGlob = pattern.includes('*') || pattern.includes('?')
  if (!isGlob) {
    try {
      const s = await lstat(abs)
      if (s.isSymbolicLink()) return []
      if (s.isFile()) return s.size <= MAX_DOC_BYTES ? [abs] : []
      if (s.isDirectory()) {
        const files: string[] = []
        for await (const f of walkDocs(abs)) files.push(f)
        return files
      }
    } catch { return [] }
  }

  const searchRoot = globSearchRoot(abs)
  const match = compileGlob(toPosixPath(abs))
  const files: string[] = []
  for await (const full of walkDocs(searchRoot)) {
    if (match(toPosixPath(full))) files.push(full)
  }
  return files
}

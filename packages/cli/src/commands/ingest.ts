import path from 'path'
import { scanCodebase, summarizeForPrompt } from '../codebase.js'
import { findDocFiles, parseDocFile } from '../docs.js'
import { parseOpenApiFile } from '../openapi.js'
import { assertSafeUploadUrl, HTTP_TIMEOUT_MS } from '../pusher.js'
import { parseStrictArgs } from './shared.js'

const OPENAPI_USAGE = 'Usage: testpulse ingest-openapi <file> --push <api-url> --project <slug> [--token <token>]'
const DOCS_USAGE = 'Usage: testpulse ingest-docs <path-or-glob> --push <api-url> --project <slug> [--token <token>]'
const CODEBASE_USAGE = 'Usage: testpulse scan-codebase <path> --push <api-url> --project <slug> [--extract] [--token <token>]'

export async function runIngestOpenApi(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    push: { type: 'string' },
    project: { type: 'string' },
    token: { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }, OPENAPI_USAGE)

  if (values.help) { console.log(OPENAPI_USAGE); return }

  const file = positionals[0]
  const pushUrl = typeof values.push === 'string' ? values.push : undefined
  const project = typeof values.project === 'string' ? values.project : undefined
  const token = typeof values.token === 'string' ? values.token : undefined
  if (!file || !pushUrl || !project) {
    console.error(OPENAPI_USAGE)
    process.exit(2)
  }

  const absolutePath = path.resolve(process.cwd(), file)
  console.log(`\nTestpulse — parsing ${absolutePath}\n`)
  const targets = await parseOpenApiFile(absolutePath)
  console.log(`Found ${targets.length} operations.`)

  const endpoint = pushUrl.replace(/\/$/, '') + `/api/projects/${encodeURIComponent(project)}/coverage-targets`
  const tok = token ?? process.env.TESTPULSE_TOKEN
  assertSafeUploadUrl(endpoint, Boolean(tok))
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(tok ? { authorization: `Bearer ${tok}` } : {})
    },
    body: JSON.stringify({ source: path.basename(file), targets }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  })
  if (!res.ok) {
    const body = await res.text()
    console.error(`Upload failed: ${res.status} ${res.statusText} — ${body}`)
    process.exit(2)
  }
  const data = await res.json() as { inserted: number; total: number }
  console.log(`Uploaded ${data.inserted} new targets (total now: ${data.total}) to ${endpoint}`)
}

export async function runIngestDocs(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    push: { type: 'string' },
    project: { type: 'string' },
    token: { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }, DOCS_USAGE)

  if (values.help) { console.log(DOCS_USAGE); return }

  const pattern = positionals[0]
  const pushUrl = typeof values.push === 'string' ? values.push : undefined
  const project = typeof values.project === 'string' ? values.project : undefined
  const token = typeof values.token === 'string' ? values.token : undefined
  if (!pattern || !pushUrl || !project) {
    console.error(DOCS_USAGE)
    process.exit(2)
  }

  const files = await findDocFiles(process.cwd(), pattern)
  if (files.length === 0) {
    console.error(`No .txt / .md / .docx files found matching "${pattern}"`)
    process.exit(2)
  }
  console.log(`\nTestpulse — ingesting ${files.length} document(s)\n`)

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const tok = token ?? process.env.TESTPULSE_TOKEN
  const endpoint = pushUrl.replace(/\/$/, '') + `/api/projects/${encodeURIComponent(project)}/docs`
  assertSafeUploadUrl(endpoint, Boolean(tok))
  if (tok) headers['authorization'] = `Bearer ${tok}`

  let uploaded = 0
  for (const file of files) {
    const parsed = await parseDocFile(file)
    console.log(`  ${parsed.filename} — ${parsed.charCount} chars, ${parsed.chunks.length} chunks`)

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: parsed.filename,
        contentText: parsed.fullText.slice(0, 500_000),
        chunks: parsed.chunks,
        charCount: parsed.charCount,
        source: 'cli-ingest'
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    })
    if (!res.ok) {
      const body = await res.text()
      console.error(`  ✗ upload failed: ${res.status} — ${body}`)
      continue
    }
    uploaded++
  }
  console.log(`\nUploaded ${uploaded}/${files.length} document(s)`)
  if (uploaded < files.length) process.exitCode = 2
}

export async function runScanCodebase(argv: string[]): Promise<void> {
  const { values, positionals } = parseStrictArgs(argv, {
    push: { type: 'string' },
    project: { type: 'string' },
    token: { type: 'string' },
    extract: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  }, CODEBASE_USAGE)

  if (values.help) { console.log(CODEBASE_USAGE); return }

  const targetDir = positionals[0]
  const pushUrl = typeof values.push === 'string' ? values.push : undefined
  const project = typeof values.project === 'string' ? values.project : undefined
  const token = typeof values.token === 'string' ? values.token : undefined
  const extract = values.extract === true
  if (!targetDir || !pushUrl || !project) {
    console.error(CODEBASE_USAGE)
    process.exit(2)
  }

  const absolutePath = path.resolve(process.cwd(), targetDir)
  console.log(`\nTestpulse — scanning codebase at ${absolutePath}\n`)

  const files = await scanCodebase(absolutePath)
  if (files.length === 0) {
    console.error('No relevant source files found (controllers, services, models, middleware, config)')
    process.exit(2)
  }

  const byLayer = new Map<string, number>()
  for (const f of files) byLayer.set(f.layer, (byLayer.get(f.layer) ?? 0) + 1)
  console.log(`Found ${files.length} files:`)
  for (const [layer, count] of byLayer) console.log(`  ${layer}: ${count}`)
  console.log()

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const tok = token ?? process.env.TESTPULSE_TOKEN
  const baseUrl = pushUrl.replace(/\/$/, '')
  assertSafeUploadUrl(baseUrl, Boolean(tok))
  if (tok) headers['authorization'] = `Bearer ${tok}`

  if (extract) {
    console.log('Running LLM extraction…')
    const summary = summarizeForPrompt(files)
    const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project)}/codebase-scan`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ codebaseSummary: summary, fileCount: files.length }),
      signal: AbortSignal.timeout(120_000)
    })
    if (!res.ok) {
      const body = await res.text()
      console.error(`Extraction failed: ${res.status} — ${body}`)
      process.exit(2)
    }
    const data = await res.json() as { endpointsFound: number; docsStored: number }
    console.log(`Extracted ${data.endpointsFound} endpoints, stored ${data.docsStored} doc chunks`)
  } else {
    console.log('Storing as project docs (raw mode)…')
    let uploaded = 0
    for (const f of files) {
      const chunks = [{
        index: 0,
        heading: `[${f.layer.toUpperCase()}] ${f.relativePath}`,
        text: f.content.slice(0, 50_000)
      }]
      const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project)}/docs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          filename: `[codebase] ${f.relativePath}`,
          contentText: f.content.slice(0, 500_000),
          chunks,
          charCount: f.content.length,
          source: 'codebase-scan'
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      })
      if (!res.ok) {
        const body = await res.text()
        console.error(`  ✗ upload failed for ${f.relativePath}: ${res.status} — ${body}`)
        continue
      }
      uploaded++
    }
    console.log(`Uploaded ${uploaded}/${files.length} files as project docs`)
    if (uploaded < files.length) {
      process.exitCode = 2
      return
    }
  }

  console.log(`\nDone. Gap analysis will now use this code as context.`)
}

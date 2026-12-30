import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import { assertSafeUploadUrl, pushRun } from '../../src/pusher.js'
import { runIngestDocs, runIngestOpenApi, runScanCodebase } from '../../src/commands/ingest.js'
import { computeScore } from '../../src/scoring.js'

const TEST_SECRET = 'AKIAIOSFODNN7EXAMPLQ'
const OVER_LIMIT_BYTES = 5 * 1024 * 1024 + 1024

function makeSummary() {
  return {
    filesScanned: 1,
    totalIssues: 0,
    critical: 0,
    score: 100,
    details: computeScore({ tests: 1, files: 1, cleanFiles: 1, critical: 0, warning: 0, info: 0 })
  }
}

function makeStreamingResponse(chunkSize: number, chunkCount: number, status = 200, onCancel?: () => void): Response {
  let sent = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunkCount) {
        controller.close()
        return
      }
      sent++
      controller.enqueue(new Uint8Array(chunkSize).fill(0x61))
    },
    cancel() {
      onCancel?.()
    }
  })
  return new Response(stream, { status, headers: { 'content-type': 'text/plain' } })
}

async function withStubbedFetch(
  impl: typeof fetch,
  fn: () => Promise<void>
): Promise<void> {
  const orig = globalThis.fetch
  globalThis.fetch = impl
  try {
    await fn()
  } finally {
    globalThis.fetch = orig
  }
}

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const orig = console.error
  const lines: string[] = []
  console.error = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  try {
    await fn()
  } finally {
    console.error = orig
  }
  return lines.join('\n')
}

test('assertSafeUploadUrl: requires https:// for non-loopback hosts even without a token', async () => {
  await withEnv({ TESTPULSE_ALLOW_INSECURE_HTTP: undefined }, async () => {
    for (const hasToken of [false, true]) {
      assert.throws(
        () => assertSafeUploadUrl('http://api.example.com/api/runs', hasToken),
        /https:\/\/.*loopback|loopback.*https:\/\//is
      )
      assert.throws(() => assertSafeUploadUrl('http://localhost.evil.com/api/runs', hasToken), /unencrypted http/i)
      assert.doesNotThrow(() => assertSafeUploadUrl('https://api.example.com/api/runs', hasToken))
      assert.doesNotThrow(() => assertSafeUploadUrl('http://localhost:3000/api/runs', hasToken))
      assert.doesNotThrow(() => assertSafeUploadUrl('http://127.0.0.1:3000/api/runs', hasToken))
      assert.doesNotThrow(() => assertSafeUploadUrl('http://[::1]:3000/api/runs', hasToken))
    }
    assert.throws(() => assertSafeUploadUrl('file:///etc/passwd', false), /protocol/i)
    assert.throws(
      () => assertSafeUploadUrl(`http://user:${TEST_SECRET}@[invalid`, false),
      (err: Error) => !err.message.includes(TEST_SECRET)
    )
  })

  await withEnv({ TESTPULSE_ALLOW_INSECURE_HTTP: '1' }, async () => {
    const stderr = await captureStderr(async () => {
      assert.doesNotThrow(() => assertSafeUploadUrl('http://internal.corp:3000/api/runs', false))
    })
    assert.match(stderr, /unencrypted http/i)
  })
})

test('pushRun: sets redirect:error, blocks non-loopback http without token, redacts errors, bounds body, validates runId', async () => {
  await withEnv({ TESTPULSE_ALLOW_INSECURE_HTTP: undefined, TESTPULSE_TOKEN: undefined }, async () => {
    let called = false
    await withStubbedFetch(async () => {
      called = true
      return new Response(JSON.stringify({ runId: 'r1' }), { status: 200 })
    }, async () => {
      await assert.rejects(
        () => pushRun([], makeSummary(), { url: 'http://api.example.com', projectSlug: 'p' }),
        /unencrypted http/i
      )
      assert.equal(called, false)
    })

    // Verifies redirect: 'error' is passed and redirect failures propagate
    let seenRedirect: RequestRedirect | undefined
    await withStubbedFetch(async (_url, init) => {
      seenRedirect = init?.redirect
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') })
    }, async () => {
      await assert.rejects(
        () => pushRun([], makeSummary(), { url: 'https://api.example.com', projectSlug: 'p', token: 'tok' }),
        /fetch failed/i
      )
      assert.equal(seenRedirect, 'error')
    })

    // Redacts secrets and collapses newlines in error response text
    await withStubbedFetch(async () => new Response(`boom ${TEST_SECRET}\n::error::fake`, { status: 500, statusText: 'Err' }), async () => {
      await assert.rejects(
        () => pushRun([], makeSummary(), { url: 'https://api.example.com', projectSlug: 'p' }),
        (err: Error) => !err.message.includes(TEST_SECRET) && !err.message.includes('\n') && err.message.includes('[REDACTED]')
      )
    })

    // Rejects oversized streaming response and cancels stream
    let canceled = false
    await withStubbedFetch(async () => makeStreamingResponse(1024 * 1024, 20, 500, () => { canceled = true }), async () => {
      await assert.rejects(
        () => pushRun([], makeSummary(), { url: 'https://api.example.com', projectSlug: 'p' }),
        /byte limit/i
      )
      assert.equal(canceled, true)
    })

    // Rejects oversized content-length header immediately
    await withStubbedFetch(async () => new Response('x', { status: 200, headers: { 'content-length': String(OVER_LIMIT_BYTES) } }), async () => {
      await assert.rejects(
        () => pushRun([], makeSummary(), { url: 'https://api.example.com', projectSlug: 'p' }),
        /byte limit/i
      )
    })

    // Rejects missing / empty / non-string runId and invalid JSON
    for (const payload of ['not json', '{}', JSON.stringify({ runId: '' }), JSON.stringify({ runId: 123 })]) {
      await withStubbedFetch(async () => new Response(payload, { status: 200 }), async () => {
        await assert.rejects(
          () => pushRun([], makeSummary(), { url: 'https://api.example.com', projectSlug: 'p' }),
          /runId|invalid JSON/i
        )
      })
    }
  })
})

test('ingest commands: enforce https without token, set redirect:error, redact/bound errors, release streams', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-ingest-sec-'))
  const origExit = process.exit
  const origExitCode = process.exitCode
  const origCwd = process.cwd()
  process.exit = ((code?: number) => { throw new Error(`EXIT:${code ?? 0}`) }) as typeof process.exit

  try {
    const specFile = path.join(dir, 'api.yaml')
    await writeFile(specFile, 'openapi: 3.0.3\npaths:\n  /health:\n    get:\n      responses:\n        "200": {}\n')
    const docFile = path.join(dir, 'guide.md')
    await writeFile(docFile, '# Guide\nHello world\n')
    const srcFile = path.join(dir, 'order.controller.ts')
    await writeFile(srcFile, 'export class OrderController { list() {} }\n')
    process.chdir(dir)

    await withEnv({ TESTPULSE_ALLOW_INSECURE_HTTP: undefined, TESTPULSE_TOKEN: undefined }, async () => {
      // Non-loopback http:// rejected without token before fetch
      let fetched = false
      await withStubbedFetch(async () => {
        fetched = true
        return new Response('{}', { status: 200 })
      }, async () => {
        await assert.rejects(() => runIngestOpenApi([specFile, '--push', 'http://api.example.com', '--project', 'p']), /unencrypted http/i)
        await assert.rejects(() => runIngestDocs(['guide.md', '--push', 'http://api.example.com', '--project', 'p']), /unencrypted http/i)
        await assert.rejects(() => runScanCodebase([dir, '--push', 'http://api.example.com', '--project', 'p']), /unencrypted http/i)
        await assert.rejects(() => runScanCodebase([dir, '--extract', '--push', 'http://api.example.com', '--project', 'p']), /unencrypted http/i)
        assert.equal(fetched, false)
      })

      // redirect: 'error' passed on every upload fetch + secret redaction + newline stripping
      const redirects: Array<RequestRedirect | undefined> = []
      await withStubbedFetch(async (_url, init) => {
        redirects.push(init?.redirect)
        return new Response(`fail ${TEST_SECRET}\n::error::inject`, { status: 500, statusText: 'Bad' })
      }, async () => {
        const stderr = await captureStderr(async () => {
          await assert.rejects(() => runIngestOpenApi([specFile, '--push', 'https://api.example.com', '--project', 'p']), /EXIT:2/)
          process.exitCode = undefined
          await runIngestDocs(['guide.md', '--push', 'https://api.example.com', '--project', 'p'])
          assert.equal(process.exitCode, 2)
          process.exitCode = undefined
          await runScanCodebase([dir, '--push', 'https://api.example.com', '--project', 'p'])
          assert.equal(process.exitCode, 2)
          process.exitCode = undefined
          await assert.rejects(() => runScanCodebase([dir, '--extract', '--push', 'https://api.example.com', '--project', 'p']), /EXIT:2/)
        })
        assert.equal(redirects.length, 4)
        assert.ok(redirects.every(r => r === 'error'), `expected redirect: error on all calls, got ${redirects.join(', ')}`)
        assert.ok(!stderr.includes(TEST_SECRET), `secret leaked in stderr: ${stderr}`)
        assert.ok(!stderr.includes('\n::error::inject'), `newline injection in stderr: ${stderr}`)
        assert.ok(stderr.includes('[REDACTED]'))
      })

      // Streaming body > 5 MiB is rejected and canceled
      let canceled = false
      await withStubbedFetch(async () => makeStreamingResponse(1024 * 1024, 20, 500, () => { canceled = true }), async () => {
        await assert.rejects(
          () => runIngestOpenApi([specFile, '--push', 'https://api.example.com', '--project', 'p']),
          /byte limit/i
        )
        assert.equal(canceled, true)
      })

      // Success paths in multi-file loops cancel unread response bodies cleanly
      let docsCanceled = 0
      await withStubbedFetch(async () => makeStreamingResponse(8, 20, 200, () => { docsCanceled++ }), async () => {
        process.exitCode = undefined
        await runIngestDocs(['guide.md', '--push', 'https://api.example.com', '--project', 'p'])
        await runScanCodebase([dir, '--push', 'https://api.example.com', '--project', 'p'])
        assert.equal(docsCanceled, 2)
      })
    })
  } finally {
    process.chdir(origCwd)
    process.exit = origExit
    process.exitCode = origExitCode
    await rm(dir, { recursive: true, force: true })
  }
})

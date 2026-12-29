/**
 * Reads a Fetch Response body as UTF-8 while enforcing a strict byte limit.
 * Rejects immediately when Content-Length exceeds `maxBytes` and cancels the
 * underlying stream if streamed bytes exceed `maxBytes`.
 */
export async function readBoundedText(res: Response, maxBytes: number, label = 'HTTP response'): Promise<string> {
  const cl = res.headers.get('content-length')
  if (cl !== null) {
    const declared = Number(cl)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`${label} exceeded ${maxBytes} byte limit`)
    }
  }
  if (!res.body) {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf-8') > maxBytes) {
      throw new Error(`${label} exceeded ${maxBytes} byte limit`)
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`${label} exceeded ${maxBytes} byte limit`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf-8')
}

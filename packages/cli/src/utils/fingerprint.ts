import { createHash } from 'crypto'

export function fingerprintFor(rule: string, relativePath: string, lineContent: string, occurrence = 1): string {
  const normalized = lineContent.trim().replace(/\s+/g, ' ')
  const suffix = occurrence > 1 ? `::#${occurrence}` : ''
  const input = `${rule}::${relativePath}::${normalized}${suffix}`
  return createHash('sha256').update(input).digest('hex').slice(0, 12)
}

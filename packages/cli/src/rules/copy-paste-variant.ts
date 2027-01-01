import type { Issue } from '../types.js'
import type { PlaywrightTestCase } from '../parsers/playwright-model.js'

function fileBaseName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath
}

const EMAIL_RE = /(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,24}/g
const HTTP_STATUS_RE = /^[1-5]\d\d$/

/** Replace string/number literals so we can detect structural duplicates. */
function normalizeName(name: string): string {
  let s = name.slice(0, 2000).replace(/['"][^'"]*['"]/g, '__STR__')
  if (s.includes('@')) s = s.replace(EMAIL_RE, '__EMAIL__')
  s = s.replace(/\b\d+(?:\.\d+)?\b/g, m => (HTTP_STATUS_RE.test(m) ? m : '__NUM__'))
  return s.trim().toLowerCase()
}

function assertSignature(tc: PlaywrightTestCase): string {
  return tc.asserts.map(a => a.matcher).join(',')
}

export function copyPasteVariant(testCases: PlaywrightTestCase[], filePath: string): Issue[] {
  if (testCases.length < 2) return []

  const groups = new Map<string, PlaywrightTestCase[]>()

  for (const tc of testCases) {
    const sig = assertSignature(tc)
    if (!sig) continue
    const key = `${normalizeName(tc.name)}|||${sig}`
    let group = groups.get(key)
    if (!group) {
      group = []
      groups.set(key, group)
    }
    group.push(tc)
  }

  const issues: Issue[] = []
  const fileName = fileBaseName(filePath)

  for (const group of groups.values()) {
    if (group.length < 2) continue
    // Confirm they're genuinely different (not identical names)
    const distinctNames = new Set(group.map(t => t.name))
    if (distinctNames.size < 2) continue

    const first = group[0]
    const names = [...distinctNames].slice(0, 3).map(n => `"${n}"`).join(', ')
    issues.push({
      rule: 'copy-paste-variant',
      severity: 'warning',
      message: `${group.length} tests in ${fileName} differ only in data values (${names}…) — consolidate with a for (const ... of ...) loop`,
      line: first.line,
      category: 'ai-slop',
      suggestion: `Use for (const item of [...]) { test(\`${normalizeName(first.name)}\`, async ({ page }) => { … }) } to consolidate variants`
    })
  }

  return issues
}

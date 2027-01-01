// Generates docs/RULES.md from the rule registry so the documentation cannot drift from the code.
// Usage: pnpm --filter testpulse exec tsc && node scripts/gen-rules-doc.mjs
import { writeFileSync } from 'fs'
import { RULE_REGISTRY } from '../packages/cli/dist/rule-registry.js'

const titles = {
  'ai-slop': 'Test quality ("AI slop")',
  'security-hygiene': 'Security hygiene in test code',
  'ai-app': 'Tests of LLM-backed apps'
}
const sevIcon = { critical: '✗ critical', warning: '⚠ warning', info: 'ℹ info' }
const escapeCell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
const rules = Object.values(RULE_REGISTRY)
let rendered = 0
let out = `# Rule reference\n\n_Generated from \`packages/cli/src/rule-registry.ts\` (${rules.length} rules). Do not edit by hand: run \`node scripts/gen-rules-doc.mjs\`._\n\n`
out += 'Severity scoring (v2 density): weights are critical 10, warning 3, info 1 over the number of analysed tests (minimum 10), mapped to a 0–100 score and A–F grade (any critical caps the grade at B and exits 1 unless `--no-exit` is passed). See [docs/CONFIG.md](CONFIG.md) for the exact formula.\n'
out += 'Rules are heuristics and can be wrong; see [docs/VALIDATION.md](VALIDATION.md) for how they were measured and [docs/CONFIG.md](CONFIG.md) to silence or re-grade one.\n\n'
for (const cat of Object.keys(titles)) {
  const group = rules.filter(r => r.category === cat).sort((a, b) => a.id.localeCompare(b.id))
  if (group.length === 0) continue
  rendered += group.length
  out += `## ${titles[cat]}\n\n| Rule | Severity | Frameworks | What it catches |\n| --- | --- | --- | --- |\n`
  for (const r of group) {
    const desc = `${r.defaultOff ? '**Off by default.** ' : ''}${r.description}`
    out += `| \`${escapeCell(r.id)}\` | ${sevIcon[r.severity]} | ${escapeCell(r.frameworks.join(', '))} | ${escapeCell(desc)} |\n`
  }
  out += '\n'
}
if (rendered !== rules.length) {
  const known = new Set(Object.keys(titles))
  const missing = rules.filter(r => !known.has(r.category)).map(r => `${r.id} (${r.category})`)
  throw new Error(`Rule count mismatch: rendered ${rendered} of ${rules.length} rules (unknown categories: ${missing.join(', ')})`)
}
out += '## Not rules, but commands\n\n`rules` (list registered static rules), `security-coverage` (OpenAPI × tests matrix, SARIF, diff & scaffolding), `mcp` (built-in stdio MCP server), `baseline` (ratchet mode), `init`, `ai-coverage` (OWASP LLM test coverage), `audit-mcp` and `judge` are separate commands, documented in [docs/CLI.md](CLI.md) and [docs/MCP.md](MCP.md).\n'
writeFileSync(new URL('../docs/RULES.md', import.meta.url), out)
console.log(`wrote docs/RULES.md (${rules.length} rules)`)

import test from 'node:test'
import assert from 'node:assert/strict'
import type { GapSuggestion } from '../src/api.js'
import { formatSuggestionAsFeature, formatSuggestionsAsMarkdown } from '../src/components/gap-export.js'

function makeSuggestion(overrides: Partial<GapSuggestion> = {}): GapSuggestion {
  return {
    id: 'sug-1',
    targetId: 'tgt-1',
    title: 'Rejects unauthenticated access',
    rationale: 'Protected endpoint must return 401 without a token',
    severity: 'critical',
    steps: [
      'Given no Authorization header',
      'When I send GET /orders',
      'Then status 401'
    ],
    model: 'claude-haiku',
    createdAt: '2026-12-29T00:00:00Z',
    targetVerb: 'GET',
    targetPath: '/orders',
    targetDomain: 'orders',
    targetSummary: 'List orders',
    ...overrides
  }
}

test('formatSuggestionAsFeature includes review-before-running warning header', () => {
  const { content, filename } = formatSuggestionAsFeature(makeSuggestion())
  assert.match(filename, /\.feature$/)
  assert.match(content, /^#.*review.*before running/im)
})

test('formatSuggestionAsFeature neutralizes CR/LF in all interpolated fields and steps', () => {
  const suggestion = makeSuggestion({
    title: 'Auth check\nScenario: Evil\r\n  Given injected',
    rationale: 'Needs auth\nFeature: Hijacked\r@evil',
    targetVerb: 'GET\nScenario: VerbInject',
    targetPath: '/orders\r\n  Then pathInject',
    targetSummary: 'List orders\n  When summaryInject',
    steps: [
      'Given a user\nScenario: StepInject\r\n  Given pwned',
      'Then status 401'
    ]
  })

  const { content } = formatSuggestionAsFeature(suggestion)
  const lines = content.split(/\r?\n/)

  assert.equal(lines.filter(l => /^Feature:/.test(l)).length, 1)
  assert.equal(lines.filter(l => /^\s*Scenario:/.test(l)).length, 1)
  assert.equal(lines.filter(l => /^\s*@evil/.test(l)).length, 0)
  assert.equal(lines.filter(l => /^\s*Given (injected|pwned)/.test(l)).length, 0)
  assert.equal(lines.filter(l => /^\s*When summaryInject/.test(l)).length, 0)
  assert.equal(lines.filter(l => /^\s*Then pathInject/.test(l)).length, 0)
  assert.ok(!content.includes('\r'), 'output must not contain raw CR characters')
})

test('formatSuggestionsAsMarkdown neutralizes CR/LF in metadata, fields, and steps', () => {
  const suggestion = makeSuggestion({
    title: 'Title\n### Fake Heading\r\nExtra',
    rationale: 'Why\n# Top Heading',
    targetVerb: 'POST\n## Fake Endpoint',
    targetPath: '/items\r\n## Another Endpoint',
    targetSummary: 'Summary\n> injected quote',
    targetDomain: 'billing\n## Fake Domain',
    steps: ['Given line1\n```\n# Markdown break']
  })

  const md = formatSuggestionsAsMarkdown('proj\n# Injected', [suggestion])
  const lines = md.split(/\r?\n/)

  assert.equal(lines.filter(l => /^# /.test(l)).length, 1)
  assert.equal(lines.filter(l => /^## /.test(l)).length, 1)
  assert.equal(lines.filter(l => /^### /.test(l)).length, 1)
  assert.equal(lines.filter(l => /^> injected quote/.test(l)).length, 0)
  assert.ok(!md.includes('\r'), 'markdown output must not contain raw CR characters')
})

test('formatSuggestionsAsMarkdown uses dynamic backtick fence longer than any run in steps', () => {
  const mdTriple = formatSuggestionsAsMarkdown('demo', [
    makeSuggestion({
      steps: ['Given payload ```json', '{"a":1}', '```']
    })
  ])
  assert.match(mdTriple, /^````gherkin$/m)
  assert.match(mdTriple, /^````$/m)

  const mdQuad = formatSuggestionsAsMarkdown('demo', [
    makeSuggestion({
      steps: ['Given nested ````text', 'value', '````']
    })
  ])
  assert.match(mdQuad, /^`````gherkin$/m)
  assert.match(mdQuad, /^`````$/m)

  const mdPlain = formatSuggestionsAsMarkdown('demo', [makeSuggestion()])
  assert.match(mdPlain, /^```gherkin$/m)
  assert.match(mdPlain, /^```$/m)
})

test('gap exports neutralize Unicode line separators U+2028 and U+2029 including severity', () => {
  const suggestion = makeSuggestion({
    title: 'Checks\u2028token\u2029expiry',
    rationale: 'LineA\u2028LineB\u2029LineC',
    targetSummary: 'Sum\u2028mary\u2029text',
    steps: ['Given a\u2028b\u2029c'],
    severity: 'critical\u2028Scenario: Evil' as GapSuggestion['severity']
  })

  const { content } = formatSuggestionAsFeature(suggestion)
  assert.ok(!content.includes('\u2028') && !content.includes('\u2029'), '.feature must not contain U+2028/U+2029')
  assert.equal(content.split(/\r?\n/).filter(l => /^\s*Scenario:/.test(l)).length, 1)

  const md = formatSuggestionsAsMarkdown('proj\u2028slug', [suggestion])
  assert.ok(!md.includes('\u2028') && !md.includes('\u2029'), 'markdown must not contain U+2028/U+2029')
})

test('formatSuggestionsAsMarkdown escapes Markdown/HTML control chars in inline fields while keeping fenced code blocks intact', () => {
  const suggestion = makeSuggestion({
    title: 'Alert ![tracker](https://evil.example/pixel) <img src=x onerror=alert(1)> `code`',
    rationale: 'See <script>alert(1)</script> and [click](https://evil.example) plus `inline`',
    targetVerb: 'GET`![v](https://evil.example)`',
    targetPath: '/orders/<id>[0]',
    targetSummary: 'Summary <svg onload=1> [link](https://evil.example) `x`',
    targetDomain: 'billing<script>`x`',
    steps: ['Given body contains <xml>[1]</xml> and `tick`']
  })

  const md = formatSuggestionsAsMarkdown('proj<tag>`x`[1]', [suggestion])
  assert.ok(!md.includes('![tracker](https://evil.example/pixel)'), 'must neutralize markdown image injection')
  assert.ok(!md.includes('![v](https://evil.example)'), 'must neutralize markdown image in verb')
  assert.ok(!md.includes('[click](https://evil.example)'), 'must neutralize markdown link in rationale')
  assert.ok(!md.includes('[link](https://evil.example)'), 'must neutralize markdown link in summary')
  assert.ok(!md.includes('<img src=x onerror=alert(1)>'), 'must escape raw img HTML')
  assert.ok(!md.includes('<script>alert(1)</script>'), 'must escape raw script HTML')
  assert.ok(!md.includes('<svg onload=1>'), 'must escape raw svg HTML')
  assert.ok(!md.includes('<id>'), 'must escape angle brackets in path')
  assert.ok(!md.includes('<tag>'), 'must escape angle brackets in project slug')
  assert.ok(!md.includes('`code`'), 'must escape backticks in title')
  assert.ok(!md.includes('`inline`'), 'must escape backticks in rationale')
  assert.ok(md.includes('```gherkin\nGiven body contains <xml>[1]</xml> and `tick`\n```'), 'fenced code block content must stay intact')
})

import { useState } from 'react'
import type { GapAnalyzeResult, GapSuggestion } from '../api.js'
import {
  formatSuggestionAsFeature,
  formatSuggestionsAsMarkdown,
  triggerDownload
} from './gap-export.js'

function groupByEndpoint(suggestions: GapSuggestion[]): Array<{ key: string; verb: string; path: string; summary: string | null; domain: string | null; items: GapSuggestion[] }> {
  const map = new Map<string, { key: string; verb: string; path: string; summary: string | null; domain: string | null; items: GapSuggestion[] }>()
  for (const s of suggestions) {
    const key = `${s.targetVerb} ${s.targetPath}`
    const bucket = map.get(key) ?? {
      key,
      verb: s.targetVerb,
      path: s.targetPath,
      summary: s.targetSummary,
      domain: s.targetDomain,
      items: []
    }
    bucket.items.push(s)
    map.set(key, bucket)
  }
  return Array.from(map.values())
}

export function GapSuggestionsPanel({
  suggestions,
  projectSlug,
  readOnly = false,
  running,
  analyzeError,
  lastResult,
  onAnalyze,
  onRefresh,
  onDryRun,
  onSetBlockedPaths,
  blockedPaths
}: {
  suggestions: GapSuggestion[]
  projectSlug: string
  readOnly?: boolean
  running: boolean
  analyzeError: string | null
  lastResult: GapAnalyzeResult | null
  onAnalyze: () => void
  onRefresh: () => void
  onDryRun: () => void
  onSetBlockedPaths: (paths: string[]) => void
  blockedPaths: string[]
}) {
  const groups = groupByEndpoint(suggestions)
  const hasData = groups.length > 0
  const [showAdvanced, setShowAdvanced] = useState(blockedPaths.length > 0)
  // the raw text is kept as typed: rebuilding it from the parsed list would erase a comma as soon as it is entered
  const [blockedText, setBlockedText] = useState(blockedPaths.join(', '))

  function downloadMarkdown() {
    const content = formatSuggestionsAsMarkdown(projectSlug, suggestions)
    const date = new Date().toISOString().slice(0, 10)
    triggerDownload(content, `testpulse-gaps-${projectSlug}-${date}.md`, 'text/markdown')
  }

  return (
    <div className="panel">
      <div className="gap-header">
        <div>
          <h2>Gap analysis <span className="muted small">(Claude Haiku suggestions)</span></h2>
          <p className="muted small gap-caveat">
            Heuristic, not exhaustive. Always human-review before acting. Regenerates only when the endpoint or its existing coverage changes.
          </p>
        </div>
        <div className="gap-actions">
          {hasData && (
            <button className="ghost" onClick={downloadMarkdown} disabled={running}>
              Export as Markdown
            </button>
          )}
          {!readOnly && hasData && (
            <button className="ghost" onClick={onRefresh} disabled={running}>
              {running ? 'Running…' : 'Regenerate all'}
            </button>
          )}
          {!readOnly && (
            <button className="primary" onClick={onAnalyze} disabled={running}>
              {running ? 'Analysing…' : hasData ? 'Analyse new endpoints' : 'Run gap analysis'}
            </button>
          )}
        </div>
      </div>

      {!readOnly && (
        <>
          <div className="gap-advanced-toggle">
            <button className="ghost small" onClick={() => setShowAdvanced(!showAdvanced)}>
              {showAdvanced ? '▾' : '▸'} Privacy / advanced
            </button>
          </div>
          {showAdvanced && (
            <div className="gap-advanced">
              <div className="field">
                <span className="field-label">Blocked path globs (comma-separated) — endpoints matching these are not sent to the LLM</span>
                <input
                  type="text"
                  className="project"
                  style={{ width: '100%' }}
                  value={blockedText}
                  placeholder="**/internal/**, /admin/**"
                  onChange={e => {
                    setBlockedText(e.target.value)
                    onSetBlockedPaths(e.target.value.split(',').map(s => s.trim()).filter(Boolean))
                  }}
                />
              </div>
              <button className="ghost small" onClick={onDryRun} disabled={running}>
                Dry run (see exactly what would be sent, no LLM call)
              </button>
            </div>
          )}
        </>
      )}

      {analyzeError && <div className="error" style={{ marginTop: 12 }}>Analysis failed: {analyzeError}</div>}

      {lastResult && !analyzeError && lastResult.dryRun && (
        <div className="gap-result muted small">
          <strong>Dry run.</strong> Would analyse {lastResult.wouldAnalyse} endpoints with {lastResult.model}. Unchanged: {lastResult.cached ?? 0}. Skipped by block globs: {lastResult.skippedByBlock ?? 0}. Over the per-request limit: {lastResult.skippedByLimit ?? 0}.
          {lastResult.payloads && lastResult.payloads.length > 0 && (
            <details style={{ marginTop: 8 }}>
              <summary>Exactly what would be sent</summary>
              <pre className="gap-steps" style={{ maxHeight: 400, overflow: 'auto' }}>
                {[`SYSTEM\n${lastResult.system ?? ''}`, ...lastResult.payloads.map(p => p.message)].join('\n\n────────\n\n')}
              </pre>
            </details>
          )}
        </div>
      )}

      {lastResult && !analyzeError && !lastResult.dryRun && (
        <div className="gap-result muted small">
          Analysed {lastResult.generated > 0 || lastResult.cached > 0 || lastResult.failed ? '—' : 'done.'}
          {' '}generated {lastResult.generated} new suggestions,
          {' '}{lastResult.cached} cached,
          {lastResult.failed ? ` ${lastResult.failed} failed,` : ''}
          {lastResult.skippedByBlock ? ` ${lastResult.skippedByBlock} skipped by block globs.` : ''}
          {lastResult.skippedByLimit ? ` ${lastResult.skippedByLimit} left over the per-request limit: run again to continue.` : ''}
          {lastResult.message ? ` ${lastResult.message}` : ''}
        </div>
      )}

      {lastResult && lastResult.errors && lastResult.errors.length > 0 && (
        <div className="gap-errors">
          <div className="gap-errors-title">First error:</div>
          <pre>{lastResult.errors[0]}</pre>
          {lastResult.errors.length > 1 && (
            <div className="muted small">+ {lastResult.errors.length - 1} more errors (all likely the same cause).</div>
          )}
        </div>
      )}

      {!hasData && !running && (
        <div className="empty" style={{ marginTop: 16 }}>
          {readOnly ? (
            <>No gap suggestions recorded for this demo project yet.</>
          ) : (
            <>
              No suggestions yet. Upload an OpenAPI spec first, then click <strong>Run gap analysis</strong> above.
              Each uncovered or thinly-covered endpoint is analysed by Claude Haiku to identify missing test scenarios.
            </>
          )}
        </div>
      )}

      {hasData && (
        <div className="gap-groups">
          {groups.map(group => (
            <GapGroup key={group.key} group={group} />
          ))}
        </div>
      )}
    </div>
  )
}

function GapGroup({ group }: { group: { verb: string; path: string; summary: string | null; domain: string | null; items: GapSuggestion[] } }) {
  const [open, setOpen] = useState(true)
  return (
    <div className="gap-group">
      <div className="gap-group-header" onClick={() => setOpen(!open)}>
        <span className={`verb-pill verb-${group.verb.toLowerCase()}`}>{group.verb}</span>
        <code>{group.path}</code>
        {group.domain && <span className="muted small">· <code>{group.domain}</code></span>}
        <span className="muted small">· {group.items.length} suggestion{group.items.length !== 1 ? 's' : ''}</span>
        <span className="chevron">{open ? '▾' : '▸'}</span>
      </div>
      {group.summary && <div className="gap-summary muted small">{group.summary}</div>}
      {open && (
        <div className="gap-items">
          {group.items.map(item => <GapItem key={item.id} item={item} />)}
        </div>
      )}
    </div>
  )
}

function GapItem({ item }: { item: GapSuggestion }) {
  const [stepsOpen, setStepsOpen] = useState(false)

  function downloadFeature() {
    const { filename, content } = formatSuggestionAsFeature(item)
    triggerDownload(content, filename, 'text/x-gherkin')
  }

  return (
    <div className={`gap-item ${item.severity}`}>
      <div className="gap-item-head">
        <span className={`badge ${item.severity}`}>{item.severity}</span>
        <strong className="gap-title">{item.title}</strong>
      </div>
      {item.rationale && <div className="gap-rationale muted small">{item.rationale}</div>}
      <div className="gap-item-actions">
        <button className="ghost small" onClick={() => setStepsOpen(!stepsOpen)}>
          {stepsOpen ? 'Hide steps' : 'Show steps'}
        </button>
        <button className="ghost small" onClick={downloadFeature} title="Download scaffolded .feature file with these Gherkin steps">
          Download .feature
        </button>
      </div>
      {stepsOpen && (
        <pre className="gap-steps">
          {item.steps.join('\n')}
        </pre>
      )}
    </div>
  )
}

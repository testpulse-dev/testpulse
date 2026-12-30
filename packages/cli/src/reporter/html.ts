import path from 'path'
import { MIN_TESTS, type ScoreResult } from '../scoring.js'
import type { SecurityCoverageReport, SecurityGap } from '../security/coverage.js'
import type { AnalysisResult, IssueSeverity } from '../types.js'
import { redactSecrets } from '../utils/redact.js'
import type { JsonReportMeta } from './sarif.js'

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}

/** Escape untrusted text before interpolating into HTML text nodes or quoted attributes. */
export function escapeHtml(str: string): string {
  return String(str).replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch])
}

function toRelPath(rootDir: string, file: string): string {
  const rel = path.relative(rootDir, file).replace(/\\/g, '/')
  return rel || path.basename(file) || file
}

function gradeTone(grade: ScoreResult['grade']): string {
  if (grade === 'A') return 'good'
  if (grade === 'B') return 'ok'
  if (grade === 'C') return 'warn'
  return 'bad'
}

function coverageTone(pct: number): string {
  if (pct >= 80) return 'good'
  if (pct >= 50) return 'warn'
  return 'bad'
}

const SHARED_CSS = `
:root {
  --bg: #f8fafc;
  --surface: #ffffff;
  --surface-muted: #f1f5f9;
  --border: #e2e8f0;
  --text: #0f172a;
  --text-muted: #475569;
  --good: #15803d;
  --good-bg: #dcfce7;
  --ok: #0369a1;
  --ok-bg: #e0f2fe;
  --warn: #b45309;
  --warn-bg: #fef3c7;
  --bad: #b91c1c;
  --bad-bg: #fee2e2;
  --info: #1d4ed8;
  --info-bg: #dbeafe;
  --accent: #0f172a;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}
.container {
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 16px 48px;
}
.header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px 16px;
  margin-bottom: 20px;
}
.header h1 {
  margin: 0;
  font-size: 1.5rem;
  letter-spacing: -0.01em;
}
.subtitle {
  color: var(--text-muted);
  font-size: 0.9rem;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 18px 20px;
  margin-bottom: 20px;
}
.score-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 14px;
  align-items: stretch;
}
.metric {
  background: var(--surface-muted);
  border-radius: 8px;
  padding: 12px 14px;
}
.metric-label {
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  margin-bottom: 4px;
}
.metric-value {
  font-size: 1.4rem;
  font-weight: 700;
}
.metric-sub {
  font-size: 0.82rem;
  color: var(--text-muted);
  margin-top: 2px;
}
.tone-good { color: var(--good); }
.tone-ok { color: var(--ok); }
.tone-warn { color: var(--warn); }
.tone-bad { color: var(--bad); }
.pills {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 0.82rem;
  font-weight: 600;
}
.pill-critical { background: var(--bad-bg); color: var(--bad); }
.pill-warning { background: var(--warn-bg); color: var(--warn); }
.pill-info { background: var(--info-bg); color: var(--info); }
.pill-neutral { background: var(--surface-muted); color: var(--text-muted); }
.controls {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}
.filter-group {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.filter-btn {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
}
.filter-btn.active {
  background: var(--accent);
  color: #ffffff;
  border-color: var(--accent);
}
.search-input {
  min-width: 240px;
  flex: 1 1 240px;
  max-width: 380px;
  padding: 7px 11px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 0.9rem;
  color: var(--text);
  background: var(--surface);
}
.status-line {
  font-size: 0.85rem;
  color: var(--text-muted);
  margin-bottom: 10px;
}
.finding-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.finding {
  border: 1px solid var(--border);
  border-left-width: 4px;
  border-radius: 8px;
  padding: 12px 14px;
  background: var(--surface);
}
.finding[data-severity="critical"] { border-left-color: var(--bad); }
.finding[data-severity="warning"] { border-left-color: var(--warn); }
.finding[data-severity="info"] { border-left-color: var(--info); }
.finding.hidden { display: none; }
.finding-top {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 6px;
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 4px;
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
}
.badge-critical { background: var(--bad-bg); color: var(--bad); }
.badge-warning { background: var(--warn-bg); color: var(--warn); }
.badge-info { background: var(--info-bg); color: var(--info); }
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.86rem;
}
.loc { font-weight: 600; word-break: break-word; }
.rule-tag {
  color: var(--text-muted);
  background: var(--surface-muted);
  padding: 2px 7px;
  border-radius: 4px;
}
.scenario {
  font-size: 0.84rem;
  color: var(--text-muted);
  margin-bottom: 4px;
}
.message {
  font-size: 0.94rem;
}
.suggestion {
  margin-top: 6px;
  font-size: 0.88rem;
  color: var(--good);
  background: #f0fdf4;
  padding: 6px 10px;
  border-radius: 6px;
}
.empty {
  padding: 22px;
  text-align: center;
  color: var(--good);
  background: #f0fdf4;
  border: 1px solid #bbf7d0;
  border-radius: 8px;
  font-weight: 600;
}
.empty-filter {
  padding: 18px;
  text-align: center;
  color: var(--text-muted);
  background: var(--surface-muted);
  border-radius: 8px;
  display: none;
}
.empty-filter.visible { display: block; }
.table-wrap {
  overflow-x: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.88rem;
}
th, td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}
th {
  background: var(--surface-muted);
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}
th.center, td.center {
  text-align: center;
  white-space: nowrap;
}
.cell-pass {
  background: var(--good-bg);
  color: var(--good);
  font-weight: 700;
}
.cell-fail {
  background: var(--bad-bg);
  color: var(--bad);
  font-weight: 700;
}
.cell-na {
  color: var(--text-muted);
}
.tested-hints {
  margin-top: 4px;
  font-size: 0.78rem;
  color: var(--text-muted);
}
.matrix-legend {
  margin-top: 10px;
}
.parse-errors li {
  margin-bottom: 6px;
}
`

const FILTER_SCRIPT = `
(function () {
  var activeSeverity = 'all';
  var buttons = document.querySelectorAll('.filter-btn');
  var search = document.getElementById('filter-search');
  var items = document.querySelectorAll('[data-filter-item]');
  var countEl = document.getElementById('filter-count');
  var emptyEl = document.getElementById('filter-empty');

  function applyFilters() {
    var q = search ? search.value.trim().toLowerCase() : '';
    var shown = 0;
    for (var i = 0; i < items.length; i++) {
      var el = items[i];
      var sev = el.dataset.severity || '';
      var hay = (el.dataset.search || '').toLowerCase();
      var matchSev = activeSeverity === 'all' || sev === activeSeverity;
      var matchText = !q || hay.indexOf(q) !== -1;
      if (matchSev && matchText) {
        el.classList.remove('hidden');
        shown++;
      } else {
        el.classList.add('hidden');
      }
    }
    if (countEl) {
      countEl.textContent = 'Showing ' + shown + ' of ' + items.length;
    }
    if (emptyEl) {
      if (items.length > 0 && shown === 0) {
        emptyEl.classList.add('visible');
      } else {
        emptyEl.classList.remove('visible');
      }
    }
  }

  for (var i = 0; i < buttons.length; i++) {
    buttons[i].addEventListener('click', function (e) {
      var btn = e.currentTarget;
      activeSeverity = btn.dataset.filter || 'all';
      for (var j = 0; j < buttons.length; j++) {
        buttons[j].classList.remove('active');
      }
      btn.classList.add('active');
      applyFilters();
    });
  }

  if (search) {
    search.addEventListener('input', applyFilters);
  }
  applyFilters();
})();
`

const SEVERITY_ORDER: Record<IssueSeverity, number> = { critical: 0, warning: 1, info: 2 }

export function toHtml(
  results: AnalysisResult[],
  rootDir: string,
  score: number,
  details: ScoreResult,
  meta?: JsonReportMeta
): string {
  const flatFindings = results.flatMap(r => {
    const rel = toRelPath(rootDir, r.file)
    return r.issues.map(issue => ({ rel, issue }))
  })
  flatFindings.sort((a, b) =>
    SEVERITY_ORDER[a.issue.severity] - SEVERITY_ORDER[b.issue.severity]
    || a.rel.localeCompare(b.rel)
    || a.issue.line - b.issue.line
  )

  const critical = flatFindings.filter(f => f.issue.severity === 'critical').length
  const warning = flatFindings.filter(f => f.issue.severity === 'warning').length
  const info = flatFindings.filter(f => f.issue.severity === 'info').length
  const failed = results.filter(r => Boolean(r.parseError))
  const clean = results.filter(r => r.issues.length === 0 && !r.parseError).length

  const metaPills: string[] = []
  if (meta?.baseline) {
    metaPills.push(`<span class="pill pill-neutral">Baseline: ${meta.baseline.existing} existing, ${meta.baseline.resolved} resolved (${meta.baseline.total} total)</span>`)
  }
  if (meta?.suppressed !== undefined && meta.suppressed > 0) {
    metaPills.push(`<span class="pill pill-neutral">Suppressed (ignores.json): ${meta.suppressed}</span>`)
  }
  if (meta?.inlineSuppressed !== undefined && meta.inlineSuppressed > 0) {
    metaPills.push(`<span class="pill pill-neutral">Suppressed inline: ${meta.inlineSuppressed}</span>`)
  }

  const findingsHtml = flatFindings.length === 0
    ? `<div class="empty">No quality or security-hygiene issues found.</div>`
    : `<div class="controls">
        <div class="filter-group" role="group" aria-label="Filter by severity">
          <button type="button" class="filter-btn active" data-filter="all">All (${flatFindings.length})</button>
          <button type="button" class="filter-btn" data-filter="critical">Critical (${critical})</button>
          <button type="button" class="filter-btn" data-filter="warning">Warning (${warning})</button>
          <button type="button" class="filter-btn" data-filter="info">Info (${info})</button>
        </div>
        <input id="filter-search" class="search-input" type="search" placeholder="Filter by file, rule, message, scenario..." aria-label="Filter findings">
      </div>
      <div id="filter-count" class="status-line">Showing ${flatFindings.length} of ${flatFindings.length}</div>
      <div class="finding-list">
        ${flatFindings.map(({ rel, issue }) => {
          const line = Math.max(1, issue.line)
          const message = redactSecrets(issue.message)
          const suggestion = issue.suggestion ? redactSecrets(issue.suggestion) : undefined
          const scenarioName = issue.scenarioName ? redactSecrets(issue.scenarioName) : undefined
          const searchHay = [rel, issue.rule, issue.category ?? '', scenarioName ?? '', message, suggestion ?? ''].join(' ')
          const categoryTag = issue.category ? ` <span class="mono rule-tag">${escapeHtml(issue.category)}</span>` : ''
          const scenarioHtml = scenarioName
            ? `<div class="scenario">Scenario: <strong>${escapeHtml(scenarioName)}</strong></div>`
            : ''
          const suggestionHtml = suggestion
            ? `<div class="suggestion">&rarr; ${escapeHtml(suggestion)}</div>`
            : ''
          return `<article class="finding" data-filter-item="1" data-severity="${escapeHtml(issue.severity)}" data-search="${escapeHtml(searchHay)}">
            <div class="finding-top">
              <span class="badge badge-${escapeHtml(issue.severity)}">${escapeHtml(issue.severity)}</span>
              <span class="mono loc">${escapeHtml(rel)}:${line}</span>
              <span class="mono rule-tag">${escapeHtml(issue.rule)}</span>${categoryTag}
            </div>
            ${scenarioHtml}
            <div class="message">${escapeHtml(message)}</div>
            ${suggestionHtml}
          </article>`
        }).join('\n        ')}
      </div>
      <div id="filter-empty" class="empty-filter">No findings match the current filter.</div>`

  const parseErrorsHtml = failed.length === 0
    ? ''
    : `<section class="card">
        <h2>Could Not Be Analysed (${failed.length})</h2>
        <ul class="parse-errors">
          ${failed.map(r => `<li><span class="mono">${escapeHtml(toRelPath(rootDir, r.file))}</span>: ${escapeHtml(redactSecrets(r.parseError ?? ''))}</li>`).join('\n          ')}
        </ul>
      </section>`

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Testpulse Report — ${score}/100 (Grade ${escapeHtml(details.grade)})</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <main class="container">
    <header class="header">
      <h1>Testpulse Quality Report</h1>
      <span class="subtitle">${results.length} file(s) scanned${meta?.baseline ? ' (baseline active)' : ''}</span>
    </header>

    <section class="card" aria-label="Score summary">
      <div class="score-grid">
        <div class="metric">
          <div class="metric-label">Quality Score</div>
          <div class="metric-value tone-${gradeTone(details.grade)}">${score}/100</div>
          <div class="metric-sub">Grade ${escapeHtml(details.grade)} (v${details.version})</div>
        </div>
        <div class="metric">
          <div class="metric-label">Clean Files</div>
          <div class="metric-value">${details.cleanFilesPercent}%</div>
          <div class="metric-sub">${clean}/${results.length} file(s)</div>
        </div>
        <div class="metric">
          <div class="metric-label">Tests Analysed</div>
          <div class="metric-value">${details.tests}</div>
          <div class="metric-sub">${details.tests < MIN_TESTS ? `Scored as min ${MIN_TESTS}` : 'Direct test count'}</div>
        </div>
        <div class="metric">
          <div class="metric-label">Findings / 100 Tests</div>
          <div class="metric-value">${details.findingsPer100Tests}</div>
          <div class="metric-sub">${flatFindings.length} total issue(s)</div>
        </div>
      </div>
      <div class="pills">
        <span class="pill pill-critical">Critical: ${critical}</span>
        <span class="pill pill-warning">Warning: ${warning}</span>
        <span class="pill pill-info">Info: ${info}</span>
        ${metaPills.join('\n        ')}
      </div>
    </section>

    <section class="card" aria-label="Findings">
      <h2>Findings (${flatFindings.length})</h2>
      ${findingsHtml}
    </section>

    ${parseErrorsHtml}
  </main>
  <script>${FILTER_SCRIPT}</script>
</body>
</html>`
}

function matrixCell(applicable: boolean, covered: boolean, label: string): string {
  if (!applicable) {
    return `<td class="center cell-na" title="${escapeHtml(label)}: not applicable per spec">&middot;</td>`
  }
  if (covered) {
    return `<td class="center cell-pass" title="${escapeHtml(label)}: tested">&#10003;</td>`
  }
  return `<td class="center cell-fail" title="${escapeHtml(label)}: missing">&#10007;</td>`
}

function gapLocation(gap: SecurityGap, specRel: string, rootDir: string): string {
  if (gap.check === 'undocumented-endpoint-tested' && gap.testFile) {
    const rel = toRelPath(rootDir, gap.testFile)
    return gap.testLine ? `${rel}:${gap.testLine}` : rel
  }
  return gap.line ? `${specRel}:${gap.line}` : specRel
}

export function securityCoverageToHtml(
  report: SecurityCoverageReport,
  specFile: string,
  rootDir: string,
  diff?: { baseRef: string; changedOperations: number; totalOperations: number }
): string {
  const specRel = toRelPath(rootDir, specFile)
  const critical = report.gaps.filter(g => g.severity === 'critical').length
  const warning = report.gaps.filter(g => g.severity === 'warning').length
  const info = report.gaps.filter(g => g.severity === 'info').length

  const sortedGaps = [...report.gaps].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.path.localeCompare(b.path)
  )

  const diffBadge = diff
    ? `<span class="pill pill-neutral">Diff vs ${escapeHtml(diff.baseRef)}: ${diff.changedOperations}/${diff.totalOperations} operation(s)</span>`
    : ''

  const matrixHtml = report.rows.length === 0
    ? `<div class="empty">No OpenAPI operations matched the security coverage scope.</div>`
    : `<div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>ENDPOINT</th>
              <th class="center">AUTH</th>
              <th class="center">401</th>
              <th class="center">403</th>
              <th class="center">BOLA</th>
              <th class="center">INPUT</th>
            </tr>
          </thead>
          <tbody>
            ${report.rows.map(row => {
              const endpoint = `${row.verb} ${row.path}`
              const hints = row.testedAt.slice(0, 3).map(t => {
                const rel = toRelPath(rootDir, t.file)
                return `${rel}:${t.line} (${redactSecrets(t.scenarioName)})`
              })
              const extra = row.testedAt.length > 3 ? ` +${row.testedAt.length - 3} more` : ''
              const hintsHtml = hints.length > 0
                ? `<div class="tested-hints">${hints.map(h => escapeHtml(h)).join(' &middot; ')}${escapeHtml(extra)}</div>`
                : ''
              return `<tr>
                <td><span class="mono">${escapeHtml(endpoint)}</span>${hintsHtml}</td>
                <td class="center">${row.secured ? '&#128274;' : '&mdash;'}</td>
                ${matrixCell(row.applicable.unauth, row.covered.unauth, '401 Unauthenticated')}
                ${matrixCell(row.applicable.forbidden, row.covered.forbidden, '403 Forbidden')}
                ${matrixCell(row.applicable['cross-user'], row.covered['cross-user'], 'BOLA/IDOR')}
                ${matrixCell(row.applicable['invalid-input'], row.covered['invalid-input'], 'Input Validation')}
              </tr>`
            }).join('\n            ')}
          </tbody>
        </table>
      </div>
      <div class="status-line matrix-legend">&#10003; tested &nbsp;&nbsp; &#10007; missing &nbsp;&nbsp; &middot; not applicable per spec</div>`

  const gapsHtml = sortedGaps.length === 0
    ? `<div class="empty">No security coverage gaps detected.</div>`
    : `<div class="controls">
        <div class="filter-group" role="group" aria-label="Filter gaps by severity">
          <button type="button" class="filter-btn active" data-filter="all">All (${sortedGaps.length})</button>
          <button type="button" class="filter-btn" data-filter="critical">Critical (${critical})</button>
          <button type="button" class="filter-btn" data-filter="warning">Warning (${warning})</button>
          <button type="button" class="filter-btn" data-filter="info">Info (${info})</button>
        </div>
        <input id="filter-search" class="search-input" type="search" placeholder="Filter by check, endpoint, detail..." aria-label="Filter gaps">
      </div>
      <div id="filter-count" class="status-line">Showing ${sortedGaps.length} of ${sortedGaps.length}</div>
      <div class="finding-list">
        ${sortedGaps.map(gap => {
          const endpoint = `${gap.verb} ${gap.path}`
          const loc = gapLocation(gap, specRel, rootDir)
          const detail = redactSecrets(gap.detail)
          const searchHay = [gap.check, endpoint, detail, loc].join(' ')
          return `<article class="finding" data-filter-item="1" data-severity="${escapeHtml(gap.severity)}" data-search="${escapeHtml(searchHay)}">
            <div class="finding-top">
              <span class="badge badge-${escapeHtml(gap.severity)}">${escapeHtml(gap.severity)}</span>
              <span class="mono loc">${escapeHtml(endpoint)}</span>
              <span class="mono rule-tag">${escapeHtml(gap.check)}</span>
              <span class="mono rule-tag">${escapeHtml(loc)}</span>
            </div>
            <div class="message">${escapeHtml(detail)}</div>
          </article>`
        }).join('\n        ')}
      </div>
      <div id="filter-empty" class="empty-filter">No gaps match the current filter.</div>`

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Testpulse Security Coverage — ${report.coveragePct}%</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <main class="container">
    <header class="header">
      <h1>Testpulse Security Coverage</h1>
      <span class="subtitle">Spec: <span class="mono">${escapeHtml(specRel)}</span></span>
    </header>

    <section class="card" aria-label="Coverage summary">
      <div class="score-grid">
        <div class="metric">
          <div class="metric-label">Security Coverage</div>
          <div class="metric-value tone-${coverageTone(report.coveragePct)}">${report.coveragePct}%</div>
          <div class="metric-sub">${report.satisfiedChecks}/${report.applicableChecks} applicable checks</div>
        </div>
        <div class="metric">
          <div class="metric-label">Operations</div>
          <div class="metric-value">${report.rows.length}</div>
          <div class="metric-sub">OpenAPI targets</div>
        </div>
        <div class="metric">
          <div class="metric-label">Total Gaps</div>
          <div class="metric-value">${report.gaps.length}</div>
          <div class="metric-sub">${critical} critical, ${warning} warning, ${info} info</div>
        </div>
      </div>
      <div class="pills">
        <span class="pill pill-critical">Critical: ${critical}</span>
        <span class="pill pill-warning">Warning: ${warning}</span>
        <span class="pill pill-info">Info: ${info}</span>
        ${diffBadge}
      </div>
    </section>

    <section class="card" aria-label="Endpoint security matrix">
      <h2>Endpoint Coverage Matrix</h2>
      ${matrixHtml}
    </section>

    <section class="card" aria-label="Security coverage gaps">
      <h2>Security Gaps (${sortedGaps.length})</h2>
      ${gapsHtml}
    </section>
  </main>
  <script>${FILTER_SCRIPT}</script>
</body>
</html>`
}

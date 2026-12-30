import { analyzeSourceForPlayground } from '/playground/engine.js';

const PRESETS = {
  'playwright-ai': {
    framework: 'playwright',
    code: [
      "import { test, expect } from '@playwright/test'",
      '',
      "test('creates a booking', async ({ request }) => {",
      "  const res = await request.post('/api/bookings', {",
      "    data: { guest: 'Ada Lovelace', nights: 3 }",
      '  })',
      '  expect(res.status()).toBe(201)',
      '})',
      '',
      "test('lists active bookings', async ({ request, page }) => {",
      '  await page.waitForTimeout(1000)',
      "  const res = await request.get('/api/bookings')",
      '  const items = await res.json()',
      '  for (const item of items) {',
      '    expect(item.id).toBeDefined()',
      '  }',
      '})',
      '',
      "test('rejects invalid booking status', async ({ request }) => {",
      "  const res = await request.post('/api/bookings', { data: {} })",
      '  expect(res.status()).toBeLessThan(500)',
      '})',
    ].join('\n'),
  },
  'karate-api': {
    framework: 'karate',
    code: [
      'Feature: Bookings API',
      '',
      '  Scenario: POST booking returns 201 without checking body',
      "    Given url 'http://localhost:8080/bookings'",
      "    And request { guest: 'Ada', nights: 2 }",
      '    When method post',
      '    Then status 201',
      '',
      '  Scenario: fetch bookings without assertions',
      "    * url 'http://localhost:8080/bookings'",
      '    * def waitResult = helpers.sleep(500)',
      '    * method get',
    ].join('\n'),
  },
  'clean-playwright': {
    framework: 'playwright',
    code: [
      "import { test, expect } from '@playwright/test'",
      '',
      "test('creates a booking and rejects unauthenticated reads', async ({ request }) => {",
      "  const createRes = await request.post('/api/bookings', {",
      "    data: { guest: 'Ada Lovelace', nights: 3 }",
      '  })',
      '  expect(createRes.status()).toBe(201)',
      '  const created = await createRes.json()',
      "  expect(created.guest).toBe('Ada Lovelace')",
      '  expect(created.nights).toBe(3)',
      '',
      '  const anonRes = await request.get(`/api/bookings/${created.id}`)',
      '  expect(anonRes.status()).toBe(401)',
      '})',
    ].join('\n'),
  },
};

const editor = document.getElementById('pg-editor');
const frameworkSelect = document.getElementById('pg-framework');
const analyzeBtn = document.getElementById('pg-analyze');
const detectedBadge = document.getElementById('pg-detected');
const statusText = document.getElementById('pg-status-text');
const scoreEl = document.getElementById('pg-score');
const gradeEl = document.getElementById('pg-grade');
const testsEl = document.getElementById('pg-tests');
const countCriticalEl = document.getElementById('pg-count-critical');
const countWarningEl = document.getElementById('pg-count-warning');
const countInfoEl = document.getElementById('pg-count-info');
const parseErrorEl = document.getElementById('pg-parse-error');
const emptyEl = document.getElementById('pg-empty');
const findingsEl = document.getElementById('pg-findings');
const presetButtons = Array.from(document.querySelectorAll('.pg-preset-btn'));

function severitySymbol(severity) {
  if (severity === 'critical') return '✗';
  if (severity === 'warning') return '⚠';
  return 'ℹ';
}

function clearElement(el) {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

const MAX_INPUT_BYTES = 200 * 1024;

function showErrorState(message, statusLabel) {
  detectedBadge.textContent = '—';
  scoreEl.textContent = '—';
  gradeEl.textContent = '—';
  gradeEl.className = 'pg-grade';
  testsEl.textContent = '0';
  countCriticalEl.textContent = '0 critical';
  countWarningEl.textContent = '0 warning';
  countInfoEl.textContent = '0 info';
  parseErrorEl.textContent = message;
  parseErrorEl.classList.remove('hidden');
  emptyEl.classList.add('hidden');
  clearElement(findingsEl);
  statusText.textContent = statusLabel;
}

function renderResult(result) {
  detectedBadge.textContent = result.framework;
  testsEl.textContent = String(result.tests);

  if (result.parseError) {
    scoreEl.textContent = '—';
    gradeEl.textContent = '—';
    gradeEl.className = 'pg-grade';
    parseErrorEl.textContent = 'Parse error: ' + result.parseError;
    parseErrorEl.classList.remove('hidden');
  } else {
    scoreEl.textContent = String(result.score);
    gradeEl.textContent = result.grade;
    gradeEl.className = 'pg-grade pg-grade-' + result.grade.toLowerCase();
    parseErrorEl.textContent = '';
    parseErrorEl.classList.add('hidden');
  }

  countCriticalEl.textContent = result.counts.critical + ' critical';
  countWarningEl.textContent = result.counts.warning + ' warning';
  countInfoEl.textContent = result.counts.info + ' info';

  clearElement(findingsEl);

  if (result.issues.length === 0) {
    if (result.parseError) {
      emptyEl.classList.add('hidden');
      statusText.textContent = 'Parse error';
    } else {
      emptyEl.classList.remove('hidden');
      statusText.textContent = '0 findings';
    }
    return;
  }

  emptyEl.classList.add('hidden');
  statusText.textContent =
    result.issues.length +
    (result.issues.length === 1 ? ' finding' : ' findings') +
    (result.parseError ? ' (parse error)' : '');

  for (const issue of result.issues) {
    const li = document.createElement('li');
    li.className = 'pg-finding severity-' + issue.severity;

    const head = document.createElement('div');
    head.className = 'pg-finding-head';

    const sev = document.createElement('span');
    sev.className = 'pg-sev-icon severity-' + issue.severity;
    sev.textContent = severitySymbol(issue.severity) + ' ' + issue.severity;

    const rule = document.createElement('span');
    rule.className = 'pg-rule-id';
    rule.textContent = '[' + issue.rule + ']';

    const line = document.createElement('span');
    line.className = 'pg-line-badge';
    line.textContent = 'line ' + issue.line;

    head.appendChild(sev);
    head.appendChild(rule);
    head.appendChild(line);

    const msg = document.createElement('p');
    msg.className = 'pg-finding-msg';
    msg.textContent = issue.message;

    li.appendChild(head);
    li.appendChild(msg);

    if (issue.suggestion) {
      const sug = document.createElement('p');
      sug.className = 'pg-finding-suggestion';
      sug.textContent = '→ ' + issue.suggestion;
      li.appendChild(sug);
    }

    findingsEl.appendChild(li);
  }
}

function runAnalysis() {
  const source = editor.value;
  const byteLength = new TextEncoder().encode(source).length;
  if (byteLength > MAX_INPUT_BYTES) {
    showErrorState(
      'Input exceeds the 200 KB playground limit (' + Math.ceil(byteLength / 1024) + ' KB).',
      'Input too large'
    );
    return;
  }
  const framework = frameworkSelect.value;
  try {
    const result = analyzeSourceForPlayground(source, { framework });
    renderResult(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showErrorState('Analysis error: ' + msg, 'Analysis error');
  }
}

let debounceTimer = null;
function scheduleAnalysis() {
  if (debounceTimer !== null) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    runAnalysis();
  }, 200);
}

function setActivePreset(presetId) {
  const preset = PRESETS[presetId];
  if (!preset) return;
  for (const btn of presetButtons) {
    const isMatch = btn.getAttribute('data-preset') === presetId;
    btn.classList.toggle('active', isMatch);
    btn.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
  }
  editor.value = preset.code;
  frameworkSelect.value = 'auto';
  runAnalysis();
}

for (const btn of presetButtons) {
  btn.addEventListener('click', () => {
    const id = btn.getAttribute('data-preset');
    if (id) setActivePreset(id);
  });
}

analyzeBtn.addEventListener('click', runAnalysis);
frameworkSelect.addEventListener('change', runAnalysis);
editor.addEventListener('input', scheduleAnalysis);

setActivePreset('playwright-ai');
